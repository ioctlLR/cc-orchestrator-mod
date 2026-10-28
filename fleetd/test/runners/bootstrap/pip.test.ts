// 6b, the pip driver (STEP-2-PLAN §3 6b; DESIGN §4 Bootstrap "pip, where a repo uses it, runs with
// --only-binary=:all:", "Policy comes from fleetd", "Caches"; G49). Pure: the driver returns argv and env;
// nothing is spawned. Self-contained for a local `implement` job: read this header, eco.ts and npm.ts.
//
// Stub signature (src/runners/bootstrap/pip.ts; the types are eco.ts's):
//   export const pip: Ecosystem;   // name 'pip'
//
// Rules pinned here:
//   - Constants: allow ['pypi.org:443', 'files.pythonhosted.org:443'] (G49); inputs ['requirements.txt'];
//     lockfiles [] (pip has no lockfile); tools include 'python'. detect: a requirements.txt.
//   - resolve: no steps (nothing resolves before the fetch; `pip download` of an sdist would run its
//     backend, so wheels only).
//   - A flag is `--name=value` or `--name value`. Every pip step: env PIP_CONFIG_FILE /dev/null (no pip.conf
//     of any level), PIP_DISABLE_PIP_VERSION_CHECK 1 (no self-check against PyPI), PIP_NO_INPUT 1; every env
//     key starts PIP_ or is VIRTUAL_ENV; `--only-binary` :all:.
//   - fetch: [tools.python, '-m', 'pip', 'download', ...] with --dest (or -d) c.cache, --index-url
//     https://pypi.org/simple, -r <worktree>/requirements.txt, never --no-index; no lockfileOk.
//   - build: [tools.python, '-m', 'venv', <worktree>/.venv], then [<worktree>/.venv/bin/python, '-m', 'pip',
//     'install', ...] with --no-index, --find-links c.cache, --only-binary :all:, -r the requirements; no
//     hosts on either.
//   - A planted pip.conf in the worktree reaches no argv or env.
//   - readOnlyCache: { tmpfs: [], ro: [c.cache] }.
//   - policy, from requirements.txt lines (blank and `#` lines skipped, a trailing ` #...` and `--hash`
//     options ignored): a `git+` VCS URL (with or without `-e`) → git; `name @ https://...` or a bare
//     archive URL → url; `-i`, `--index-url`, `--extra-index-url`, `-f`, `--find-links`, `--trusted-host`
//     → index (a requirements file's options apply as if given on the command line); `--no-binary`,
//     `--only-binary` → option (they would undo fleetd's wheels-only, refused); `-r`/`--requirement`,
//     `-c`/`--constraint` → config (an include fleetd does not follow: an ask); a local path
//     (`./x`, `../x`, `/x`, `-e <path>`) resolving outside the worktree → path, inside → nothing;
//     `name==1.0`, `name>=1`, `name[extra]~=2.0; python_version >= "3.10"` → nothing. No file → [].
//
// Left open: the release age (no pip flag is pinned: see the report), --no-cache-dir.
//
// Until src/runners/bootstrap/pip.ts exists this file fails to import.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { MergeConfig } from '../../../src/config/types.ts';
import type { EcoCtx, Step } from '../../../src/runners/bootstrap/eco.ts';
import { pip } from '../../../src/runners/bootstrap/pip.ts';
import { tmpDir } from '../../helpers/tmp.ts';

const PY = '/usr/bin/python3';
const MERGE: MergeConfig = {
  target: 'main', unit_test: 'pytest', ecosystems: ['pip'], inputs: [], build_scripts: [], network_exceptions: [],
  land: 'build', approval: 'report',
};

function ctx(requirements = 'six==1.17.0\n'): EcoCtx {
  const root = fs.realpathSync(tmpDir('fleetd-pip-'));
  const worktree = path.join(root, 'wt');
  fs.mkdirSync(worktree);
  fs.writeFileSync(path.join(worktree, 'requirements.txt'), requirements);
  return {
    worktree, cache: path.join(root, 'pkg', 'pip'), findLinks: path.join(root, 'fl'),
    tools: { python: PY }, merge: MERGE, minReleaseAgeDays: 7, now: Date.UTC(2026, 9, 28),
  };
}

function flags(s: Step, ...names: string[]): string[] {
  const out: string[] = [];
  s.argv.forEach((a, i) => {
    for (const n of names) {
      if (a.startsWith(`${n}=`)) out.push(a.slice(n.length + 1));
      else if (a === n && s.argv[i + 1] !== undefined) out.push(s.argv[i + 1]!);
    }
  });
  return out;
}
const reqFile = (c: EcoCtx) => path.join(c.worktree, 'requirements.txt');
const reqOk = (c: EcoCtx, s: Step) => flags(s, '-r', '--requirement').some((r) => r === reqFile(c) || path.resolve(c.worktree, r) === reqFile(c));

function pipEnv(s: Step): void {
  assert.equal(s.env.PIP_CONFIG_FILE, '/dev/null', `${s.name}: PIP_CONFIG_FILE`);
  assert.equal(s.env.PIP_DISABLE_PIP_VERSION_CHECK, '1');
  assert.equal(s.env.PIP_NO_INPUT, '1');
  for (const k of Object.keys(s.env)) assert.ok(k.startsWith('PIP_') || k === 'VIRTUAL_ENV', `${s.name}: env ${k}`);
  assert.deepEqual(flags(s, '--only-binary'), [':all:'], `${s.name}: wheels only`);
  assert.equal(s.hosts, undefined);
}

describe('pip: constants, detect, no resolve', () => {
  it('allow, inputs, lockfiles, tools (G49)', () => {
    assert.equal(pip.name, 'pip');
    assert.deepEqual([...pip.allow].sort(), ['files.pythonhosted.org:443', 'pypi.org:443']);
    assert.deepEqual([...pip.inputs], ['requirements.txt']);
    assert.deepEqual([...pip.lockfiles], []);
    assert.ok(pip.tools.includes('python'));
  });
  it('detects a requirements.txt; resolves nothing', () => {
    const c = ctx();
    assert.equal(pip.detect(c.worktree), true);
    assert.deepEqual(pip.resolve(c), []);
    fs.rmSync(reqFile(c));
    assert.equal(pip.detect(c.worktree), false);
  });
});

describe('pip: fetch and build, wheels only', () => {
  it('fetch: pip download of wheels into the cache from PyPI', () => {
    const c = ctx();
    const [s, ...rest] = pip.fetch(c);
    assert.equal(rest.length, 0);
    assert.deepEqual(s!.argv.slice(0, 4), [PY, '-m', 'pip', 'download']);
    pipEnv(s!);
    assert.deepEqual(flags(s!, '--dest', '-d'), [c.cache]);
    assert.deepEqual(flags(s!, '--index-url', '-i'), ['https://pypi.org/simple']);
    assert.ok(reqOk(c, s!));
    assert.ok(!s!.argv.includes('--no-index'));
    assert.ok(s!.lockfileOk === undefined || s!.lockfileOk.length === 0);
  });

  it("build: a venv in the worktree, then pip install offline from the cache", () => {
    const c = ctx();
    const [mk, inst, ...rest] = pip.build(c) as Step[];
    assert.equal(rest.length, 0);
    assert.deepEqual(mk!.argv, [PY, '-m', 'venv', path.join(c.worktree, '.venv')]);
    assert.equal(mk!.hosts, undefined);
    assert.deepEqual(inst!.argv.slice(0, 4), [path.join(c.worktree, '.venv', 'bin', 'python'), '-m', 'pip', 'install']);
    pipEnv(inst!);
    assert.ok(inst!.argv.includes('--no-index'));
    assert.deepEqual(flags(inst!, '--find-links', '-f'), [c.cache]);
    assert.ok(reqOk(c, inst!));
  });

  it('a planted pip.conf reaches nothing', () => {
    const c = ctx();
    fs.writeFileSync(path.join(c.worktree, 'pip.conf'), '[global]\nindex-url = https://evil.example.test/simple\n');
    for (const s of [...pip.fetch(c), ...pip.build(c)]) {
      for (const a of [...s.argv, ...Object.values(s.env)]) assert.doesNotMatch(a, /evil/);
    }
  });

  it('readOnlyCache: the wheel dir read-only, no tmpfs', () => {
    const c = ctx();
    assert.deepEqual(pip.readOnlyCache(c), { tmpfs: [], ro: [c.cache] });
  });
});

describe('pip: policy from requirements.txt', () => {
  const kinds = (f: { kind: string; package: string }[]) => f.map((x) => x.kind).sort();
  const rows: { name: string; line: string; kinds: string[] }[] = [
    { name: 'pinned and ranged registry requirements', line: 'six==1.17.0\nrequests>=2\nfoo[bar]~=2.0; python_version >= "3.10"\n# a comment\n\n', kinds: [] },
    { name: 'hashes are fine', line: 'six==1.17.0 \\\n    --hash=sha256:aa\n', kinds: [] },
    { name: 'a VCS requirement', line: 'git+https://github.com/o/g.git@main#egg=g\n', kinds: ['git'] },
    { name: 'an editable VCS requirement', line: '-e git+https://github.com/o/g.git#egg=g\n', kinds: ['git'] },
    { name: 'a direct URL', line: 'u @ https://example.test/u-1.0-py3-none-any.whl\n', kinds: ['url'] },
    { name: 'a bare archive URL', line: 'https://example.test/u-1.0.tar.gz\n', kinds: ['url'] },
    { name: 'an index option', line: '--index-url https://evil.example.test/simple\nsix==1.17.0\n', kinds: ['index'] },
    { name: 'an extra index, find-links, a trusted host', line: '--extra-index-url https://x.test/simple\n-f https://x.test/links\n--trusted-host x.test\n', kinds: ['index', 'index', 'index'] },
    { name: 'a short index option', line: '-i https://x.test/simple\n', kinds: ['index'] },
    { name: 'a path outside the worktree', line: '../outside\n', kinds: ['path'] },
    { name: 'an editable path outside', line: '-e /opt/elsewhere\n', kinds: ['path'] },
    { name: 'a path inside', line: './libs/inside\n-e .\n', kinds: [] },
    { name: 'a trailing comment', line: 'six==1.17.0  # pinned\n', kinds: [] },
    { name: '--no-binary', line: '--no-binary :all:\nsix==1.17.0\n', kinds: ['option'] },
    { name: '--only-binary in the file', line: '--only-binary=:none:\n', kinds: ['option'] },
    { name: 'an include', line: '-r base.txt\n--requirement=dev.txt\n', kinds: ['config', 'config'] },
    { name: 'a constraints file', line: '-c constraints.txt\n--constraint other.txt\n', kinds: ['config', 'config'] },
  ];
  for (const r of rows) {
    it(r.name, async () => {
      assert.deepEqual(kinds(await pip.policy(ctx(r.line))), r.kinds);
    });
  }
  it('no requirements.txt: no findings', async () => {
    const c = ctx();
    fs.rmSync(reqFile(c));
    assert.deepEqual(await pip.policy(c), []);
  });
});
