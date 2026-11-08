// 6b, toolchains (STEP-2-PLAN §3 6b; DESIGN §4 Bootstrap "Toolchains are the fleet's (§2b), never fetched on
// a repo's word ... A repo asking for a toolchain the fleet lacks (`.python-version`, `rust-toolchain.toml`,
// `packageManager`, `.nvmrc`) fails its bootstrap with an issue for the owner, who installs it in `fleet`'s
// home"). The no-download half is each driver's env (UV_PYTHON_DOWNLOADS=never, RUSTUP_AUTO_INSTALL=0,
// pnpm's manage-package-manager-versions=false, the tools by absolute path); this file pins the check.
//
// Seam (src/runners/bootstrap/toolchain.ts; the types are eco.ts's):
//   export interface ToolchainRefusal { file: string; wants: string; why: string }
//   export function checkToolchains(o: { worktree: string; ecosystems: Pick<Ecosystem, 'name' | 'tools'>[];
//     tools: Tools; fleet: FleetToolchains }): ToolchainRefusal[];
//
// Rules pinned here:
//   - A tool an ecosystem lists in `tools` that deps.tools lacks: a refusal, file 'merge.json', wants the
//     tool's name.
//   - Only the files of the listed ecosystems are read: npm and pnpm `.nvmrc` (node) and package.json's
//     `packageManager`; uv and pip `.python-version`; cargo `rust-toolchain.toml` ([toolchain] channel) or
//     the legacy `rust-toolchain` (a bare channel line, or the same TOML). No file: no refusal.
//   - A version matches when its dotted components are a prefix of one the fleet has (`22` and `v22.22`
//     match 22.22.1; `22.21` does not). A name that is not a version (`lts/*`, `node`, `pypy3.10`, `stable`,
//     `nightly-...`) matches only a fleet toolchain of exactly that name (rust's `stable`); otherwise it is
//     a refusal, since the fleet cannot tell offline what it means.
//   - .python-version: every non-comment line must match. packageManager `<name>@<version>[+hash]`: the
//     fleet must have that manager with the same major version (the fleet's runs; nothing is downloaded);
//     no version is a refusal.
//   - A file fleetd cannot read safely (a FIFO, a symlink, over the cap: review 1) is a refusal naming it.
//   - Each refusal names its file and what it wants. The Bootstrapper checks every ecosystem before any
//     run: a refusal → nothing runs, one issue for the engineer account (on the second person's project
//     too) with kind 'toolchain', root, and a text naming each file and want; ok false with a reason naming
//     them; a card root → failRoot.
//
// Left open: the issue's title and wording, engines.node, devEngines, rust components and targets.
//
// Until src/runners/bootstrap/{toolchain,index}.ts exist this file fails to import.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { EcoName, FleetToolchains, Tools } from '../../../src/runners/bootstrap/eco.ts';
import { checkToolchains } from '../../../src/runners/bootstrap/toolchain.ts';
import { tmpDir } from '../../helpers/tmp.ts';
import { rig } from './rig.ts';

const FLEET: FleetToolchains = { node: ['22.22.1'], python: ['3.14.4'], rust: ['1.90.0', 'stable'], managers: { npm: '11.21.1', pnpm: '10.34.7' } };
const TOOLS: Tools = { node: '/n/node', npm: '/n/npm', pnpm: '/n/pnpm', cargo: '/r/cargo', uv: '/u/uv', python: '/usr/bin/python3' };
const ECO_TOOLS: Record<EcoName, (keyof Tools)[]> = { npm: ['node', 'npm'], pnpm: ['node', 'pnpm'], cargo: ['cargo'], uv: ['uv', 'python'], pip: ['python'], gradle: ['java', 'androidSdk'] };

function check(files: Record<string, string>, ecos: EcoName[], tools: Tools = TOOLS): Refusal[] {
  const wt = fs.realpathSync(tmpDir('fleetd-tc-'));
  for (const [f, body] of Object.entries(files)) fs.writeFileSync(path.join(wt, f), body);
  return checkToolchains({ worktree: wt, ecosystems: ecos.map((name) => ({ name, tools: ECO_TOOLS[name] })), tools, fleet: FLEET });
}
interface Refusal { file: string; wants: string; why: string }
const files = (r: { file: string }[]) => r.map((x) => x.file).sort();

describe('checkToolchains', () => {
  const rows: { name: string; files: Record<string, string>; ecos: EcoName[]; refused: string[] }[] = [
    { name: 'no files', files: {}, ecos: ['npm', 'uv', 'cargo'], refused: [] },
    { name: '.nvmrc 22', files: { '.nvmrc': '22\n' }, ecos: ['npm'], refused: [] },
    { name: '.nvmrc v22.22 (pnpm)', files: { '.nvmrc': 'v22.22\n' }, ecos: ['pnpm'], refused: [] },
    { name: '.nvmrc 22.21', files: { '.nvmrc': '22.21' }, ecos: ['npm'], refused: ['.nvmrc'] },
    { name: '.nvmrc 18', files: { '.nvmrc': '18\n' }, ecos: ['npm'], refused: ['.nvmrc'] },
    { name: '.nvmrc lts/*', files: { '.nvmrc': 'lts/*\n' }, ecos: ['npm'], refused: ['.nvmrc'] },
    { name: '.nvmrc when no Node ecosystem is listed', files: { '.nvmrc': '18\n' }, ecos: ['uv'], refused: [] },
    { name: 'packageManager pnpm, same major', files: { 'package.json': '{"packageManager":"pnpm@10.26.1+sha512.abc"}' }, ecos: ['pnpm'], refused: [] },
    { name: 'packageManager pnpm 9', files: { 'package.json': '{"packageManager":"pnpm@9.15.0"}' }, ecos: ['pnpm'], refused: ['package.json'] },
    { name: 'packageManager yarn', files: { 'package.json': '{"packageManager":"yarn@4.5.0"}' }, ecos: ['npm'], refused: ['package.json'] },
    { name: 'packageManager with no version', files: { 'package.json': '{"packageManager":"pnpm"}' }, ecos: ['pnpm'], refused: ['package.json'] },
    { name: 'packageManager npm 11', files: { 'package.json': '{"name":"x","packageManager":"npm@11.0.0"}' }, ecos: ['npm'], refused: [] },
    { name: 'no packageManager', files: { 'package.json': '{"name":"x"}' }, ecos: ['npm'], refused: [] },
    { name: '.python-version 3.14', files: { '.python-version': '3.14\n' }, ecos: ['uv'], refused: [] },
    { name: '.python-version 3.12 (pip)', files: { '.python-version': '3.12\n' }, ecos: ['pip'], refused: ['.python-version'] },
    { name: '.python-version, a comment and two lines', files: { '.python-version': '# pinned\n3.14.4\n3.13\n' }, ecos: ['uv'], refused: ['.python-version'] },
    { name: '.python-version pypy', files: { '.python-version': 'pypy3.10\n' }, ecos: ['uv'], refused: ['.python-version'] },
    { name: 'rust-toolchain.toml 1.90', files: { 'rust-toolchain.toml': '[toolchain]\nchannel = "1.90"\ncomponents = ["clippy"]\n' }, ecos: ['cargo'], refused: [] },
    { name: 'rust-toolchain.toml stable (the fleet has one named so)', files: { 'rust-toolchain.toml': '[toolchain]\nchannel = "stable"\n' }, ecos: ['cargo'], refused: [] },
    { name: 'rust-toolchain.toml nightly', files: { 'rust-toolchain.toml': '[toolchain]\nchannel = "nightly-2026-01-01"\n' }, ecos: ['cargo'], refused: ['rust-toolchain.toml'] },
    { name: 'rust-toolchain.toml 1.82.0', files: { 'rust-toolchain.toml': '[toolchain]\nchannel = "1.82.0"\n' }, ecos: ['cargo'], refused: ['rust-toolchain.toml'] },
    { name: 'legacy rust-toolchain, bare', files: { 'rust-toolchain': '1.90.0\n' }, ecos: ['cargo'], refused: [] },
    { name: 'legacy rust-toolchain, wrong', files: { 'rust-toolchain': '1.70.0\n' }, ecos: ['cargo'], refused: ['rust-toolchain'] },
    { name: 'several at once', files: { '.nvmrc': '18', '.python-version': '3.11' }, ecos: ['npm', 'uv'], refused: ['.nvmrc', '.python-version'] },
  ];
  for (const r of rows) it(r.name, () => assert.deepEqual(files(check(r.files, r.ecos)), r.refused));

  it('a tool the fleet lacks for a listed ecosystem: merge.json, naming the tool', () => {
    const out = check({}, ['pnpm', 'npm'], { node: '/n/node', npm: '/n/npm' });
    assert.deepEqual(out.map((x) => [x.file, x.wants]), [['merge.json', 'pnpm']]);
  });

  it('review 1: a FIFO or a /dev/zero link as .nvmrc is a refusal at once, never read', { timeout: 5000 }, () => {
    const wt = fs.realpathSync(tmpDir('fleetd-tc-'));
    assert.equal(spawnSync('mkfifo', [path.join(wt, '.nvmrc')]).status, 0, 'harness: mkfifo');
    fs.symlinkSync('/dev/zero', path.join(wt, '.python-version'));
    const out = checkToolchains({ worktree: wt, ecosystems: [{ name: 'npm', tools: [] }, { name: 'uv', tools: [] }], tools: TOOLS, fleet: FLEET });
    assert.deepEqual(files(out), ['.nvmrc', '.python-version']);
  });

  it('each refusal names what the file wants', () => {
    const [x] = check({ '.nvmrc': '18.20.4\n' }, ['npm']);
    assert.equal(x!.file, '.nvmrc');
    assert.match(x!.wants, /18\.20\.4/);
    assert.ok(x!.why.length > 0);
  });
});

describe('the Bootstrapper: a toolchain refusal', () => {
  it('runs nothing, raises one issue for the owner, fails a card root', async () => {
    const r = rig({ ecos: ['npm', 'uv'] });
    r.ecos.npm!.tools.push('node');
    r.ecos.uv!.tools.push('python');
    fs.writeFileSync(path.join(r.worktree(r.card), '.nvmrc'), '18\n');
    fs.writeFileSync(path.join(r.worktree(r.card), '.python-version'), '3.11\n');
    const res = await r.boot().bootstrap({ root: r.card, kind: 'card' });
    assert.equal(res.ok, false);
    assert.match(res.reason ?? '', /\.nvmrc/);
    assert.deepEqual(r.runner.runs, [], 'checked before any run');
    assert.equal(r.issues.length, 1);
    const i = r.issues[0]!;
    assert.equal(i.account, 'owner');
    assert.equal(i.kind, 'toolchain');
    assert.equal(i.root, r.card);
    for (const want of ['.nvmrc', '18', '.python-version', '3.11']) assert.ok(i.text.includes(want), `the issue names ${want}`);
    assert.deepEqual(r.failed.map((x) => x.root), [r.card]);
  });

  it("on the second person's project the issue is still the owner's", async () => {
    const r = rig();
    r.ecos.npm!.tools.push('node');
    fs.writeFileSync(path.join(r.worktree(r.secondCard), '.nvmrc'), '16\n');
    await r.boot().bootstrap({ root: r.secondCard, kind: 'card' });
    assert.deepEqual(r.issues.map((i) => i.account), ['owner']);
  });

  it('a spec root: the issue, no failRoot', async () => {
    const r = rig();
    r.ecos.npm!.tools.push('pnpm');
    const res = await r.boot({ tools: { npm: '/n/npm' } }).bootstrap({ root: r.spec, kind: 'spec' });
    assert.equal(res.ok, false);
    assert.equal(r.issues.length, 1);
    assert.deepEqual(r.failed, []);
  });
});
