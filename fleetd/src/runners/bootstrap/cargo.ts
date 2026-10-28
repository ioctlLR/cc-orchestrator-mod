// The cargo driver (STEP-2-PLAN §3 6b; DESIGN §4 Bootstrap "cargo", "Policy comes from fleetd", "Caches",
// "Toolchains"; G49, G146, G227). The rules are pinned in test/runners/bootstrap/cargo.test.ts. CARGO_HOME is
// the fleet-owned cache; RUSTUP_AUTO_INSTALL=0 keeps rustup from fetching a toolchain on a repo's word.
// cargo cannot build only some build.rs files, so every one runs in the offline build (G227); a repo
// .cargo/config.toml, whose precedence over fleetd's env is unchecked (G146), is an ask before the fetch.

import fs from 'node:fs';
import path from 'node:path';
import type { EcoCtx, Ecosystem, PolicyFinding, Step } from './eco.ts';
import { isObject, readToml, reportName } from './util.ts';

const CRATES_IO = new Set(['registry+https://github.com/rust-lang/crates.io-index', 'sparse+https://index.crates.io/']);
const CONFIGS = ['.cargo/config.toml', '.cargo/config'];

function step(name: string, c: EcoCtx, args: string[], extra: Partial<Step> = {}): Step {
  if (c.tools.cargo === undefined) throw new Error('cargo: the fleet has no cargo');
  return { name, argv: [c.tools.cargo, ...args], env: { CARGO_HOME: c.cache, RUSTUP_AUTO_INSTALL: '0' }, ...extra };
}

/** A repo cargo config, by its existence (a symlink or a FIFO there counts too; nothing is read). */
function configFindings(c: EcoCtx): PolicyFinding[] {
  const out: PolicyFinding[] = [];
  for (const f of CONFIGS) {
    let there = true;
    try {
      fs.lstatSync(path.join(c.worktree, f));
    } catch {
      there = false;
    }
    if (there) out.push({ kind: 'config', package: f, detail: `${f} can change how cargo fetches and builds (a rustc-wrapper runs even under cargo update); its precedence over fleetd's settings is unchecked` });
  }
  return out;
}

export const cargo: Ecosystem = {
  name: 'cargo',
  allow: ['index.crates.io:443', 'static.crates.io:443'],
  inputs: ['Cargo.toml', 'Cargo.lock'],
  lockfiles: ['Cargo.lock'],
  tools: ['cargo'],

  detect: (wt) => fs.existsSync(path.join(wt, 'Cargo.toml')),

  // cargo has no release-age setting.
  resolve: (c) => [step('resolve', c, ['update', '--workspace'], { lockfileOk: ['Cargo.lock'] })],

  fetch: (c) => [step('fetch', c, ['fetch', '--locked'])],

  build(c) {
    const out: Step[] = c.merge.network_exceptions.map((e) =>
      step(reportName('build', e.package), c, ['build', '--locked', '-p', e.package], { hosts: [...e.hosts] }));
    out.push(step('build', c, ['build', '--offline', '--locked']));
    return out;
  },

  readOnlyCache: (c) => ({ tmpfs: [], ro: [c.cache] }),

  // Before the resolve: `cargo update` already reads the config (a rustc-wrapper runs under it).
  preflight: async (c) => configFindings(c),

  async policy(c) {
    const out: PolicyFinding[] = configFindings(c);
    const lock = readToml(path.join(c.worktree, 'Cargo.lock'));
    const pkgs = Array.isArray(lock?.package) ? lock.package : [];
    for (const p of pkgs) {
      if (!isObject(p) || typeof p.name !== 'string' || typeof p.source !== 'string') continue;
      const src = p.source;
      if (src.startsWith('git+')) out.push({ kind: 'git', package: p.name, detail: `${p.name} comes from the git source ${src}` });
      else if (!CRATES_IO.has(src)) out.push({ kind: 'index', package: p.name, detail: `${p.name} comes from ${src}, not crates.io` });
    }
    return out;
  },
};
