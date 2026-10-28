// The pnpm driver (STEP-2-PLAN §3 6b; DESIGN §4 Bootstrap "pnpm", "Policy comes from fleetd", "Caches",
// "Toolchains"; SPIKE.md §11 items 1 and 4; G49, G143, G145, G233). The rules are pinned in
// test/runners/bootstrap/pnpm.test.ts. pnpm-workspace.yaml beats pnpm's environment, so fleetd's settings go
// only as `--config.<key>=<value>` flags; the env is empty. A repo .pnpmfile.cjs never runs
// (`--ignore-pnpmfile`). The build installs with --ignore-scripts, then rebuilds exactly the listed packages
// (a yaml build allow-list survives a flag one, so the list is fleetd's argv).

import fs from 'node:fs';
import path from 'node:path';
import type { EcoCtx, Ecosystem, PolicyFinding, Step } from './eco.ts';
import { EXCLUDE_NOTHING } from './npm.ts';
import { builtPackages, isObject, readText, reportName, within } from './util.ts';

const REGISTRY = 'https://registry.npmjs.org/';
const REGISTRY_HOST = 'registry.npmjs.org';

function bin(c: EcoCtx): string {
  if (c.tools.pnpm === undefined) throw new Error('pnpm: the fleet has no pnpm');
  return c.tools.pnpm;
}

function common(c: EcoCtx): string[] {
  return [
    `--config.registry=${REGISTRY}`, `--config.store-dir=${c.cache}`, '--config.side-effects-cache=false',
    '--config.manage-package-manager-versions=false', '--ignore-pnpmfile',
  ];
}

/** fleetd's flags, then `--` and the positional packages (pnpm's `--` handling unverified, as npm's nopt). */
function step(name: string, c: EcoCtx, args: string[], extra: Partial<Step> = {}, pkgs?: string[]): Step {
  return { name, argv: [bin(c), ...args, ...common(c), ...(pkgs !== undefined ? ['--', ...pkgs] : [])], env: {}, ...extra };
}

interface LockEntry { key: string; name: string; version?: string; props: Record<string, string>; resolution: Record<string, string> }

/** `name@version` with a scope's leading `@` skipped. */
function splitKey(key: string): { name: string; rest: string } {
  const at = key.indexOf('@', key.startsWith('@') ? 1 : 0);
  return at <= 0 ? { name: key, rest: '' } : { name: key.slice(0, at), rest: key.slice(at + 1) };
}

function unquote(s: string): string {
  const t = s.trim();
  if ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"'))) return t.slice(1, -1);
  return t;
}

/** `{a: b, c: d}`: a YAML flow mapping as pnpm writes it (no nesting; values with `, ` are not expected). */
function flowMap(s: string): Record<string, string> {
  const t = s.trim();
  if (!t.startsWith('{') || !t.endsWith('}')) return {};
  const out: Record<string, string> = {};
  for (const part of t.slice(1, -1).split(/,\s+/)) {
    const i = part.indexOf(':');
    if (i < 0) continue;
    out[unquote(part.slice(0, i))] = unquote(part.slice(i + 1));
  }
  return out;
}

/**
 * The `packages:` section of pnpm-lock.yaml (v6 and v9), by its fixed machine-written indentation. The
 * policy reads it after the resolve, which has rewritten the lockfile (pnpm's own output, not the repo's
 * hand-edit); a file this reader misreads yields no finding, so pnpm's own format is the assumption.
 */
export function lockPackages(text: string): LockEntry[] {
  const out: LockEntry[] = [];
  let inPackages = false;
  let cur: LockEntry | undefined;
  let block: 'resolution' | undefined;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    if (!line.startsWith(' ')) {
      inPackages = line.trim() === 'packages:';
      cur = undefined;
      continue;
    }
    if (!inPackages) continue;
    const indent = line.length - line.trimStart().length;
    const body = line.trim();
    if (indent === 2 && body.endsWith(':')) {
      const key = unquote(body.slice(0, -1));
      const { name, rest } = splitKey(key.replace(/^\//, ''));
      cur = { key, name, ...(rest !== '' ? { version: rest } : {}), props: {}, resolution: {} };
      out.push(cur);
      block = undefined;
      continue;
    }
    if (cur === undefined) continue;
    const i = body.indexOf(':');
    if (i < 0) continue;
    const k = body.slice(0, i).trim();
    const v = body.slice(i + 1).trim();
    if (indent === 4) {
      block = undefined;
      if (k === 'resolution') {
        if (v === '') block = 'resolution';
        else cur.resolution = flowMap(v);
      } else {
        cur.props[k] = unquote(v);
      }
    } else if (indent >= 6 && block === 'resolution') {
      cur.resolution[k] = unquote(v);
    }
  }
  return out;
}

function readLock(c: EcoCtx): LockEntry[] | undefined {
  const t = readText(path.join(c.worktree, 'pnpm-lock.yaml'));
  return t === undefined ? undefined : lockPackages(t);
}

export const pnpm: Ecosystem = {
  name: 'pnpm',
  allow: [`${REGISTRY_HOST}:443`],
  inputs: ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'],
  lockfiles: ['pnpm-lock.yaml'],
  tools: ['node', 'pnpm'],

  detect: (wt) => fs.existsSync(path.join(wt, 'pnpm-lock.yaml')) || fs.existsSync(path.join(wt, 'pnpm-workspace.yaml')),

  resolve: (c) => [step('resolve', c, [
    'install', '--lockfile-only', '--ignore-scripts',
    `--config.minimum-release-age=${c.minReleaseAgeDays * 1440}`, `--config.minimum-release-age-exclude=${EXCLUDE_NOTHING}`,
  ], { lockfileOk: ['pnpm-lock.yaml'] })],

  fetch: (c) => [step('fetch', c, ['fetch'])],

  build(c) {
    const { offline, exceptions } = builtPackages(c);
    const out: Step[] = [step('build', c, ['install', '--offline', '--frozen-lockfile', '--ignore-scripts'])];
    // An empty set is no rebuild: a bare `pnpm rebuild` rebuilds every package.
    if (offline.length > 0) out.push(step('build-rebuild', c, ['rebuild', '--config.dangerously-allow-all-builds=true'], {}, offline));
    for (const e of exceptions) {
      out.push(step(reportName('build', e.package), c, ['rebuild', '--config.dangerously-allow-all-builds=true'], { hosts: [...e.hosts] }, [e.package]));
    }
    return out;
  },

  readOnlyCache: (c) => ({ tmpfs: [c.cache], ro: [path.join(c.cache, 'v10', 'files'), path.join(c.cache, 'v10', 'index')] }),

  async policy(c) {
    const out: PolicyFinding[] = [];
    for (const e of readLock(c) ?? []) {
      const r = e.resolution;
      if (r.type === 'git') {
        out.push({ kind: 'git', package: e.name, detail: `${e.key} resolves to the git repo ${r.repo ?? '?'}` });
      } else if (r.type === 'directory') {
        const dir = path.resolve(c.worktree, r.directory ?? '');
        if (!within(dir, c.worktree)) out.push({ kind: 'path', package: e.name, detail: `${e.key} is the directory ${r.directory}, outside the worktree` });
      } else if (r.tarball !== undefined) {
        let host: string | undefined;
        try {
          const u = new URL(r.tarball);
          host = u.protocol === 'https:' ? u.hostname : u.protocol === 'file:' ? 'file:' : undefined;
        } catch {
          host = undefined;
        }
        if (host === 'file:' || r.tarball.startsWith('file:')) {
          const f = path.resolve(c.worktree, r.tarball.replace(/^file:/, ''));
          if (!within(f, c.worktree)) out.push({ kind: 'path', package: e.name, detail: `${e.key} is the file ${r.tarball}, outside the worktree` });
        } else if (host !== REGISTRY_HOST) {
          out.push({ kind: 'url', package: e.name, detail: `${e.key} is the tarball ${r.tarball}, not the npm registry` });
        }
      } else if (r.type !== undefined) {
        out.push({ kind: 'url', package: e.name, detail: `${e.key} has a resolution of type ${r.type}` });
      }
      if (e.props.requiresBuild === 'true') out.push({ kind: 'build-script', package: e.name, detail: `${e.key} requires a build` });
    }
    return out;
  },

  // G233: lockfile v9 no longer records requiresBuild; the store's index JSON does, once fetched.
  async fetched(c) {
    const lock = readLock(c);
    if (lock === undefined) return [];
    const want = new Map<string, string>();
    for (const e of lock) {
      for (const v of [e.version, e.props.version]) if (v !== undefined && v !== '') want.set(`-${e.name.replace(/\//g, '+')}@${v}.json`, `${e.name}@${v}`);
    }
    const index = path.join(c.cache, 'v10', 'index');
    let buckets: string[];
    try {
      buckets = fs.readdirSync(index);
    } catch {
      return [];
    }
    const found = new Set<string>();
    const out: PolicyFinding[] = [];
    for (const b of buckets.sort()) {
      let files: string[];
      try {
        files = fs.readdirSync(path.join(index, b));
      } catch {
        continue;
      }
      for (const f of files.sort()) {
        // `<hash>-<name with / as +>@<version>.json`: the hash is hex, so the first `-` ends it.
        const dash = f.indexOf('-');
        const suffix = dash < 0 ? undefined : f.slice(dash);
        if (suffix === undefined || !want.has(suffix)) continue;
        // A matching entry that is not a regular JSON file throws: skipping it could hide a build.
        const j = JSON.parse(readText(path.join(index, b, f)) ?? 'null') as { name?: unknown; version?: unknown; requiresBuild?: unknown };
        if (!isObject(j)) throw new Error(`the store index entry ${path.join(index, b, f)} is not a JSON object`);
        const id = `${String(j.name)}@${String(j.version)}`;
        if (j.requiresBuild !== true || want.get(suffix) !== id || found.has(id)) continue;
        found.add(id);
        out.push({ kind: 'build-script', package: String(j.name), detail: `${id} requires a build (the store index)` });
      }
    }
    return out;
  },
};
