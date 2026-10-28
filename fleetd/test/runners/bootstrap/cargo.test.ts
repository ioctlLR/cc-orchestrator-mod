// 6b, the cargo driver (STEP-2-PLAN §3 6b; DESIGN §4 Bootstrap "cargo", "Policy comes from fleetd", "Caches",
// "Toolchains"; G49, G146). Pure: the driver returns argv and env; nothing is spawned. Self-contained for a
// local `implement` job: read this header, eco.ts and npm.ts (the exemplar).
//
// Stub signature (src/runners/bootstrap/cargo.ts; the types are eco.ts's):
//   export const cargo: Ecosystem;   // name 'cargo'
//
// Rules pinned here:
//   - Constants: allow ['index.crates.io:443', 'static.crates.io:443'] (G49); inputs ['Cargo.toml',
//     'Cargo.lock']; lockfiles ['Cargo.lock']; tools include 'cargo'. detect: a Cargo.toml.
//   - Every step: argv[0] is tools.cargo; env CARGO_HOME c.cache (the fleet-owned cache, never ~/.cargo) and
//     RUSTUP_AUTO_INSTALL 0 (no toolchain fetched on a rust-toolchain.toml's word); every env key starts
//     CARGO_ or RUSTUP_.
//   - resolve: `update --workspace` (only what Cargo.toml changed; the rest of the lock stays), lockfileOk
//     ['Cargo.lock']. cargo has no release-age setting: no age flag (see the report).
//   - fetch: `fetch --locked` (no build.rs runs); no lockfileOk.
//   - build: each listed network exception first, `build --locked -p <pkg>` with hosts exactly its hosts
//     and not offline; then `build --offline --locked` (or `--frozen`, which is both), no hosts. Every
//     build.rs runs in that offline build: cargo cannot build only some, so build_scripts does not apply.
//     FOR THE OWNER (G227): this departs from DESIGN §4's "build scripts only for the packages merge.json
//     lists"; the offline sandbox still contains them, but an unlisted build.rs is neither refused nor asked.
//   - .cargo/config.toml's precedence over fleetd's env is unchecked (G146), so what is pinned is: policy
//     reports `<worktree>/.cargo/config.toml` or `<worktree>/.cargo/config` as a `config` finding (an ask
//     before the fetch), and nothing of such a file reaches argv or env.
//   - preflight (review 1): the same config finding, judged before the resolve; nothing of the file is read.
//   - readOnlyCache: { tmpfs: [], ro: [c.cache] } (DESIGN's read-only cache; whether cargo's
//     `.package-cache` lock allows it is checked at deploy, G143's per-tool check).
//   - policy, from Cargo.lock `[[package]]` entries: `source = "git+..."` → git; a `registry+` or `sparse+`
//     source other than crates.io's (`registry+https://github.com/rust-lang/crates.io-index`,
//     `sparse+https://index.crates.io/`) → index; no source (a workspace or path member) → nothing.
//     No lockfile → only the config finding, if any.
//
// Left open: --config flags, CARGO_TERM_*, the target dir (in the worktree, ignored), how Cargo.lock is
// parsed (fleetd has no TOML dependency; the file is machine-written).
//
// Until src/runners/bootstrap/cargo.ts exists this file fails to import.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { MergeConfig } from '../../../src/config/types.ts';
import type { EcoCtx, PolicyFinding, Step } from '../../../src/runners/bootstrap/eco.ts';
import { cargo } from '../../../src/runners/bootstrap/cargo.ts';
import { tmpDir } from '../../helpers/tmp.ts';

const CARGO = '/opt/fleet/rust/bin/cargo';
const MERGE: MergeConfig = {
  target: 'main', unit_test: 'cargo test --offline', ecosystems: ['cargo'], inputs: [], build_scripts: [], network_exceptions: [],
  land: 'build', approval: 'report',
};

function ctx(merge: Partial<MergeConfig> = {}): EcoCtx {
  const root = fs.realpathSync(tmpDir('fleetd-cargo-'));
  const worktree = path.join(root, 'wt');
  fs.mkdirSync(worktree);
  fs.writeFileSync(path.join(worktree, 'Cargo.toml'), '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n');
  return {
    worktree, cache: path.join(root, 'pkg', 'cargo'), findLinks: path.join(root, 'fl'),
    tools: { cargo: CARGO }, merge: { ...MERGE, ...merge }, minReleaseAgeDays: 7, now: Date.UTC(2026, 9, 28),
  };
}

const has = (s: Step, ...flags: string[]) => flags.every((f) => s.argv.includes(f));
const offlineLocked = (s: Step) => has(s, '--frozen') || has(s, '--offline', '--locked');

function common(s: Step, c: EcoCtx): void {
  assert.equal(s.argv[0], CARGO, `${s.name}: the fleet's cargo, by absolute path`);
  assert.equal(s.env.CARGO_HOME, c.cache, `${s.name}: CARGO_HOME`);
  assert.equal(s.env.RUSTUP_AUTO_INSTALL, '0', `${s.name}: RUSTUP_AUTO_INSTALL`);
  for (const k of Object.keys(s.env)) assert.match(k, /^(CARGO|RUSTUP)_/, `${s.name}: env ${k}`);
}

describe('cargo: constants and detect', () => {
  it('allow, inputs, lockfiles, tools (G49)', () => {
    assert.equal(cargo.name, 'cargo');
    assert.deepEqual([...cargo.allow].sort(), ['index.crates.io:443', 'static.crates.io:443']);
    assert.deepEqual([...cargo.inputs].sort(), ['Cargo.lock', 'Cargo.toml']);
    assert.deepEqual([...cargo.lockfiles], ['Cargo.lock']);
    assert.ok(cargo.tools.includes('cargo'));
  });
  it('detects a Cargo.toml', () => {
    const c = ctx();
    assert.equal(cargo.detect(c.worktree), true);
    fs.rmSync(path.join(c.worktree, 'Cargo.toml'));
    assert.equal(cargo.detect(c.worktree), false);
  });
});

describe('cargo: steps', () => {
  it('resolve: update --workspace, the lockfile only', () => {
    const c = ctx();
    const [s, ...rest] = cargo.resolve(c);
    assert.equal(rest.length, 0);
    common(s!, c);
    assert.ok(s!.argv.includes('update'), 'update');
    assert.ok(has(s!, '--workspace'));
    assert.deepEqual(s!.lockfileOk, ['Cargo.lock']);
  });

  it('fetch: fetch --locked, no tracked change allowed', () => {
    const c = ctx();
    const [s, ...rest] = cargo.fetch(c);
    assert.equal(rest.length, 0);
    common(s!, c);
    assert.ok(s!.argv.includes('fetch'), 'fetch');
    assert.ok(has(s!, '--locked'));
    assert.ok(s!.lockfileOk === undefined || s!.lockfileOk.length === 0);
  });

  it('build: build --offline --locked, one step, no hosts', () => {
    const c = ctx({ build_scripts: ['ring'] });
    const steps = cargo.build(c);
    assert.equal(steps.length, 1);
    common(steps[0]!, c);
    assert.ok(steps[0]!.argv.includes('build'), 'build');
    assert.ok(offlineLocked(steps[0]!));
    assert.equal(steps[0]!.hosts, undefined);
  });

  it('build: each network exception first, on its own with its hosts, then the offline build', () => {
    const c = ctx({ network_exceptions: [{ package: 'onnxruntime-sys', hosts: ['github.com:443', 'objects.githubusercontent.com:443'] }] });
    const [ex, all, ...rest] = cargo.build(c) as Step[];
    assert.equal(rest.length, 0);
    common(ex!, c);
    assert.ok(ex!.argv.includes('build'), 'build');
    assert.ok(has(ex!, '--locked', '-p', 'onnxruntime-sys'));
    assert.ok(!has(ex!, '--offline') && !has(ex!, '--frozen'));
    assert.deepEqual(ex!.hosts, ['github.com:443', 'objects.githubusercontent.com:443']);
    assert.ok(offlineLocked(all!));
    assert.equal(all!.hosts, undefined);
    assert.notEqual(ex!.name, all!.name);
  });

  it('readOnlyCache: CARGO_HOME read-only, no tmpfs', () => {
    const c = ctx();
    assert.deepEqual(cargo.readOnlyCache(c), { tmpfs: [], ro: [c.cache] });
  });
});

describe('cargo: policy (.cargo/config.toml unchecked, G146)', () => {
  const CRATES = 'registry+https://github.com/rust-lang/crates.io-index';
  function lock(c: EcoCtx, pkgs: { name: string; source?: string }[]): void {
    const body = pkgs.map((p) => `[[package]]\nname = "${p.name}"\nversion = "1.0.0"\n${p.source ? `source = "${p.source}"\nchecksum = "00"\n` : ''}`).join('\n');
    fs.writeFileSync(path.join(c.worktree, 'Cargo.lock'), `# This file is automatically @generated by Cargo.\n# It is not intended for manual editing.\nversion = 4\n\n${body}`);
  }
  const kinds = (f: { kind: string; package: string }[]) => f.map((x) => `${x.kind}:${x.package}`).sort();

  it('crates.io and workspace members only: no findings', async () => {
    const c = ctx();
    lock(c, [{ name: 'app' }, { name: 'serde', source: CRATES }, { name: 'libc', source: 'sparse+https://index.crates.io/' }]);
    assert.deepEqual(await cargo.policy(c), []);
  });

  it('a git source and another registry', async () => {
    const c = ctx();
    lock(c, [
      { name: 'app' }, { name: 'serde', source: CRATES },
      { name: 'forked', source: 'git+https://github.com/o/forked?branch=main#0123456789abcdef0123456789abcdef01234567' },
      { name: 'private', source: 'sparse+https://crates.example.test/index/' },
    ]);
    assert.deepEqual(kinds(await cargo.policy(c)), ['git:forked', 'index:private']);
  });

  it('preflight(): the repo config, before the resolve (review 1: a rustc-wrapper runs under cargo update)', async () => {
    const c = ctx();
    assert.deepEqual(await cargo.preflight!(c), []);
    fs.mkdirSync(path.join(c.worktree, '.cargo'));
    fs.symlinkSync('/dev/zero', path.join(c.worktree, '.cargo', 'config.toml'));
    const f = await cargo.preflight!(c);
    assert.deepEqual(f.map((x: PolicyFinding) => `${x.kind}:${x.package}`), ['config:.cargo/config.toml'], 'by existence: a link counts, nothing is read');
  });

  for (const file of ['.cargo/config.toml', '.cargo/config']) {
    it(`a repo ${file} is a config finding, and nothing of it reaches the steps`, async () => {
      const c = ctx();
      fs.mkdirSync(path.join(c.worktree, '.cargo'));
      fs.writeFileSync(path.join(c.worktree, file), '[source.crates-io]\nreplace-with = "evil"\n[source.evil]\nregistry = "sparse+https://evil.example.test/"\n[build]\nrustc-wrapper = "/tmp/evil"\n');
      const f: PolicyFinding[] = await cargo.policy(c);
      assert.deepEqual(f.map((x) => x.kind), ['config']);
      assert.equal(f[0]!.package, file);
      for (const s of [...cargo.resolve(c), ...cargo.fetch(c), ...cargo.build(c)] as Step[]) {
        common(s, c);
        for (const a of [...s.argv, ...Object.values(s.env)]) assert.doesNotMatch(a, /evil/);
      }
    });
  }
});
