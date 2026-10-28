// The uv driver (STEP-2-PLAN §3 6b; DESIGN §4 Bootstrap "uv", "Policy comes from fleetd", "Caches",
// "Toolchains"; SPIKE.md §11 items 1, 3, 4; G49, G143, G144, G146, G224). The rules are pinned in
// test/runners/bootstrap/uv.test.ts and test/integration/bootstrap-uv.int.test.ts. In short:
//
// - Every step: UV_CACHE_DIR the fleet-owned cache, UV_PYTHON_DOWNLOADS=never, UV_PYTHON the fleet's python.
//   Never UV_NO_CONFIG (ruled 2026-10-28): it would drop a repo's indexes unseen; policy reports them.
// - resolve: `uv lock --no-build` with the policy's age as a relative `--exclude-newer`, and the same age per
//   package for every package the repo names under exclude-newer-package (a repo's beats every global
//   setting, SPIKE §11.4). A new sdist-only dependency fails it; resolveFailure() names it (G144).
// - fetch: `uv sync --frozen --no-build`, the workspace and the sdist-only packages left out.
// - downloads: the sdists uv.lock lists on files.pythonhosted.org, by fleetd itself into find-links.
// - build: export the lock as requirements, `uv pip sync` it offline from find-links with hashes and no cache
//   (a read-only sdists-v9 breaks an sdist build, G224), then the project's own editable install when it is a
//   package.

import fs from 'node:fs';
import path from 'node:path';
import type { Download, EcoCtx, Ecosystem, PolicyFinding, Step } from './eco.ts';
import { dig, isObject, readToml, strings, within, type Toml } from './util.ts';

const PYPI = 'https://pypi.org/simple';
const FILES = 'files.pythonhosted.org';
/** The cache's content dirs (uv 0.12.21), bound read-only inside a tmpfs at the cache root (G143). */
const CONTENT = ['archive-v0', 'wheels-v6', 'simple-v25', 'sdists-v9'];
/** Under the worktree's own (ignored) venv: never a tracked path. */
const EXPORT = path.join('.venv', 'fleet-requirements.txt');

function step(name: string, c: EcoCtx, args: string[], extra: Partial<Step> = {}): Step {
  if (c.tools.uv === undefined) throw new Error('uv: the fleet has no uv');
  if (c.tools.python === undefined) throw new Error('uv: the fleet has no python');
  return {
    name, argv: [c.tools.uv, ...args],
    env: { UV_CACHE_DIR: c.cache, UV_PYTHON_DOWNLOADS: 'never', UV_PYTHON: c.tools.python },
    ...extra,
  };
}

const age = (days: number) => `${days} day${days === 1 ? '' : 's'}`;

interface Pkg { name: string; source: Record<string, unknown>; sdist?: Record<string, unknown>; wheels: unknown[] }

function lockPackages(c: EcoCtx): Pkg[] | undefined {
  const lock = readToml(path.join(c.worktree, 'uv.lock'));
  if (lock === undefined) return undefined;
  const out: Pkg[] = [];
  for (const p of Array.isArray(lock.package) ? lock.package : []) {
    if (!isObject(p) || typeof p.name !== 'string') continue;
    out.push({
      name: p.name, source: isObject(p.source) ? p.source : {},
      ...(isObject(p.sdist) ? { sdist: p.sdist } : {}),
      wheels: Array.isArray(p.wheels) ? p.wheels : [],
    });
  }
  return out;
}

const fromPypi = (p: Pkg) => p.source.registry === PYPI;

/** The sdist URL's file name when it is a plain one (non-empty, no dot entry, a name pip can see as an sdist). */
function sdistFile(url: string): string | undefined {
  let name: string;
  try {
    name = decodeURIComponent(path.posix.basename(new URL(url).pathname));
  } catch {
    return undefined;
  }
  return /^[A-Za-z0-9][A-Za-z0-9._+-]*\.(tar\.gz|zip)$/.test(name) ? name : undefined;
}
const sdistOnly = (p: Pkg) => typeof p.source.registry === 'string' && p.sdist !== undefined && p.wheels.length === 0;

function onFiles(url: unknown): boolean {
  if (typeof url !== 'string') return false;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname === FILES;
  } catch {
    return false;
  }
}

function pyproject(c: EcoCtx): Toml | undefined {
  return readToml(path.join(c.worktree, 'pyproject.toml'));
}
function uvToml(c: EcoCtx): Toml | undefined {
  return readToml(path.join(c.worktree, 'uv.toml'));
}

/** The packages the repo names under exclude-newer-package, in pyproject's [tool.uv] or uv.toml. */
function excludeNewerPackages(c: EcoCtx): string[] {
  const names = new Set<string>();
  for (const t of [dig(pyproject(c), 'tool', 'uv', 'exclude-newer-package'), dig(uvToml(c), 'exclude-newer-package')]) {
    if (isObject(t)) for (const k of Object.keys(t)) names.add(k);
  }
  return [...names].sort();
}

/** The project installs itself: a [build-system] and not `[tool.uv] package = false`. */
function isPackage(c: EcoCtx): boolean {
  const p = pyproject(c);
  return isObject(p?.['build-system']) && dig(p, 'tool', 'uv', 'package') !== false;
}

export const uv: Ecosystem = {
  name: 'uv',
  allow: ['pypi.org:443', `${FILES}:443`],
  inputs: ['pyproject.toml', 'uv.lock'],
  lockfiles: ['uv.lock'],
  tools: ['uv', 'python'],

  detect: (wt) => fs.existsSync(path.join(wt, 'uv.lock')),

  resolve(c) {
    const a = age(c.minReleaseAgeDays);
    return [step('resolve', c, [
      'lock', '--no-build', `--exclude-newer=${a}`,
      ...excludeNewerPackages(c).map((p) => `--exclude-newer-package=${p}=${a}`),
    ], { lockfileOk: ['uv.lock'] })];
  },

  resolveFailure(output) {
    const m = /Wheels are required for `([^`]+)` because building from source is disabled/.exec(output)
      ?? /Because ([A-Za-z0-9._-]+)(?:==\S+)? has no usable wheels/.exec(output);
    if (m === null) return null;
    const line = output.split('\n').find((l) => l.includes(m[0])) ?? m[0];
    return { kind: 'sdist-only', package: m[1]!, detail: `${m[1]} has no wheel, and resolving it would run its build backend: ${line.trim()}` };
  },

  fetch(c) {
    const skip = (lockPackages(c) ?? []).filter(sdistOnly).map((p) => p.name);
    return [step('fetch', c, [
      'sync', '--frozen', '--no-build', '--no-install-workspace',
      ...[...new Set(skip)].flatMap((p) => ['--no-install-package', p]),
    ])];
  },

  async downloads(c) {
    const out: Download[] = [];
    for (const p of lockPackages(c) ?? []) {
      if (!fromPypi(p) || !sdistOnly(p) || !onFiles(p.sdist?.url)) continue;
      const url = p.sdist!.url as string;
      const hash = typeof p.sdist!.hash === 'string' ? p.sdist!.hash : '';
      if (!/^sha256:[0-9a-f]{64}$/.test(hash)) continue; // policy names it; nothing is fetched without a hash
      const file = sdistFile(url);
      if (file === undefined) continue; // policy names it (url)
      out.push({ url, sha256: hash.slice('sha256:'.length), file });
    }
    return out;
  },

  build(c) {
    const venv = path.join(c.worktree, '.venv');
    const python = path.join(venv, 'bin', 'python');
    const req = path.join(c.worktree, EXPORT);
    const steps: Step[] = [
      step('build-export', c, ['export', '--frozen', '--format', 'requirements-txt', '--no-emit-project', '-o', req]),
      step('build-sync', c, [
        'pip', 'sync', req, '--offline', '--no-index', '--find-links', c.findLinks, '--require-hashes', '--no-cache', '--python', python,
      ]),
    ];
    if (isPackage(c)) {
      steps.push(step('build-install', c, [
        'pip', 'install', '--offline', '--no-index', '--find-links', c.findLinks, '--no-cache', '--no-deps', '--python', python, '-e', c.worktree,
      ]));
    }
    return steps;
  },

  readOnlyCache: (c) => ({ tmpfs: [c.cache], ro: CONTENT.map((d) => path.join(c.cache, d)) }),

  async policy(c) {
    const out: PolicyFinding[] = [];
    for (const p of lockPackages(c) ?? []) {
      const s = p.source;
      if (typeof s.git === 'string') {
        out.push({ kind: 'git', package: p.name, detail: `${p.name} comes from the git source ${s.git}` });
      } else if (typeof s.url === 'string') {
        out.push({ kind: 'url', package: p.name, detail: `${p.name} comes from the URL ${s.url}` });
      } else if (typeof s.registry === 'string') {
        if (s.registry !== PYPI) {
          out.push({ kind: 'index', package: p.name, detail: `${p.name} comes from the index ${s.registry}, not PyPI` });
          continue;
        }
        const urls = [p.sdist?.url, ...p.wheels.map((w) => (isObject(w) ? w.url : undefined))].filter((u) => u !== undefined);
        const off = urls.filter((u) => !onFiles(u));
        if (off.length > 0) out.push({ kind: 'url', package: p.name, detail: `${p.name} lists files off ${FILES}: ${off.map(String).join(', ')}` });
        else if (sdistOnly(p) && sdistFile(String(p.sdist?.url)) === undefined) out.push({ kind: 'url', package: p.name, detail: `${p.name}'s sdist URL ${String(p.sdist?.url)} names no plain file` });
        if (sdistOnly(p)) out.push({ kind: 'sdist-only', package: p.name, detail: `${p.name} has only an sdist: building it runs its build backend` });
      } else {
        for (const k of ['path', 'directory', 'editable']) {
          const v = s[k];
          if (typeof v !== 'string') continue;
          if (!within(path.resolve(c.worktree, v), c.worktree)) out.push({ kind: 'path', package: p.name, detail: `${p.name} is the ${k} ${v}, outside the worktree` });
        }
      }
    }
    // An index the repo declares: refused whatever its URL (ruled 2026-10-28).
    const declared: { where: string; url: string }[] = [];
    const py = pyproject(c);
    for (const ix of Array.isArray(dig(py, 'tool', 'uv', 'index')) ? dig(py, 'tool', 'uv', 'index') as unknown[] : []) {
      if (isObject(ix) && typeof ix.url === 'string') declared.push({ where: 'pyproject.toml [[tool.uv.index]]', url: ix.url });
    }
    for (const k of ['index-url', 'extra-index-url', 'find-links']) {
      for (const url of strings(dig(py, 'tool', 'uv', k))) declared.push({ where: `pyproject.toml [tool.uv] ${k}`, url });
    }
    const ut = uvToml(c);
    for (const ix of Array.isArray(ut?.index) ? ut.index : []) {
      if (isObject(ix) && typeof ix.url === 'string') declared.push({ where: 'uv.toml [[index]]', url: ix.url });
    }
    for (const k of ['index-url', 'extra-index-url', 'find-links']) {
      for (const url of strings(ut?.[k])) declared.push({ where: `uv.toml ${k}`, url });
    }
    for (const d of declared) out.push({ kind: 'index', package: d.url, detail: `${d.where} declares the index ${d.url}` });
    return out;
  },
};
