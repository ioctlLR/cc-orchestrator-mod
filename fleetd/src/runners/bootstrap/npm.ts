// The npm driver (STEP-2-PLAN §3 6b; DESIGN §4 Bootstrap "npm", "Policy comes from fleetd", "Caches"; SPIKE.md
// §11 items 2 and 4; G49, G146). The rules are pinned in test/runners/bootstrap/npm.test.ts. Pure: argv and
// env only. fleetd's settings go as `--k=v` flags (npm's command line beats a repo `.npmrc`, SPIKE §11.4), so a
// rebuild's positional args are exactly its packages.

import fs from 'node:fs';
import path from 'node:path';
import type { EcoCtx, Ecosystem, PolicyFinding, Step } from './eco.ts';
import { builtPackages, readJson, reportName, within } from './util.ts';

const REGISTRY = 'https://registry.npmjs.org/';
const REGISTRY_HOST = 'registry.npmjs.org';
/**
 * A non-empty min-release-age-exclude matching no package: a repo's `[]=*` survives an empty one (G146). A
 * space makes it a name nobody can publish, and it holds no glob metacharacter. npm takes it (SPIKE §11.4's
 * check used a non-empty value); pnpm's minimum-release-age-exclude with it is unverified.
 */
export const EXCLUDE_NOTHING = 'fleetd excludes nothing';

function bin(c: EcoCtx): string {
  if (c.tools.npm === undefined) throw new Error('npm: the fleet has no npm');
  return c.tools.npm;
}

/** fleetd's settings on every step. */
function common(c: EcoCtx): string[] {
  return [`--registry=${REGISTRY}`, `--cache=${c.cache}`, '--update-notifier=false', '--audit=false', '--fund=false'];
}

/** fleetd's flags, then `--` and the positional packages (a package name is never read as a flag). */
function step(name: string, c: EcoCtx, args: string[], extra: Partial<Step> = {}, pkgs?: string[]): Step {
  return { name, argv: [bin(c), ...args, ...common(c), ...(pkgs !== undefined ? ['--', ...pkgs] : [])], env: {}, ...extra };
}

/** `node_modules/a/node_modules/@s/b` → `@s/b`; a workspace member's key (`packages/ws`) → its name. */
function nameOf(key: string, entry: { name?: unknown }): string {
  const i = key.lastIndexOf('node_modules/');
  if (i >= 0) return key.slice(i + 'node_modules/'.length);
  return typeof entry.name === 'string' ? entry.name : key;
}

export const npm: Ecosystem = {
  name: 'npm',
  allow: [`${REGISTRY_HOST}:443`],
  inputs: ['package.json', 'package-lock.json'],
  lockfiles: ['package-lock.json'],
  tools: ['node', 'npm'],

  detect: (wt) => fs.existsSync(path.join(wt, 'package.json')),

  resolve: (c) => [step('resolve', c, [
    'install', '--package-lock-only', '--ignore-scripts=true', '--allow-git=none',
    `--min-release-age=${c.minReleaseAgeDays}`, `--min-release-age-exclude=${EXCLUDE_NOTHING}`,
  ], { lockfileOk: ['package-lock.json'] })],

  fetch: (c) => [step('fetch', c, ['ci', '--ignore-scripts=true', '--allow-git=none'])],

  build(c) {
    const { offline, exceptions } = builtPackages(c);
    const out: Step[] = [];
    // An empty set is no step: a bare `npm rebuild` rebuilds every package.
    if (offline.length > 0) out.push(step('build', c, ['rebuild', '--offline=true', '--nodedir=/usr', '--ignore-scripts=false'], {}, offline));
    for (const e of exceptions) {
      out.push(step(reportName('build', e.package), c, ['rebuild', '--nodedir=/usr', '--ignore-scripts=false'], { hosts: [...e.hosts] }, [e.package]));
    }
    return out;
  },

  readOnlyCache: (c) => ({ tmpfs: [], ro: [c.cache] }),

  async policy(c) {
    const lock = readJson(path.join(c.worktree, 'package-lock.json')) as { packages?: Record<string, Record<string, unknown>> } | undefined;
    const out: PolicyFinding[] = [];
    for (const [key, e] of Object.entries(lock?.packages ?? {})) {
      if (key === '' || e === null || typeof e !== 'object') continue;
      const pkg = nameOf(key, e);
      const resolved = typeof e.resolved === 'string' ? e.resolved : undefined;
      if (resolved !== undefined) {
        if (e.link === true || resolved.startsWith('file:')) {
          const target = path.resolve(c.worktree, resolved.replace(/^file:/, ''));
          if (!within(target, c.worktree)) out.push({ kind: 'path', package: pkg, detail: `${key} links to ${resolved}, outside the worktree` });
        } else if (/^(git\+|git:|github:|gitlab:|bitbucket:|gist:)/.test(resolved)) {
          out.push({ kind: 'git', package: pkg, detail: `${key} resolves to the git source ${resolved}` });
        } else {
          let host: string | undefined;
          try {
            const u = new URL(resolved);
            host = u.protocol === 'https:' ? u.hostname : undefined;
          } catch {
            host = undefined;
          }
          if (host !== REGISTRY_HOST) out.push({ kind: 'url', package: pkg, detail: `${key} resolves to ${resolved}, not the npm registry` });
        }
      }
      if (e.hasInstallScript === true) out.push({ kind: 'build-script', package: pkg, detail: `${key} has an install script` });
    }
    return out;
  },
};
