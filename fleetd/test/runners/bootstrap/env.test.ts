// 7g, Bootstrapper.#envFor takes a tool's read-only binds from src/daemon/tools.ts's toolBinds (STEP-7-PLAN §2.4,
// §3 7g; DESIGN §4 Bootstrap npm >= 11.10, §6 "the sandbox's $HOME is a tmpfs of only the declared toolchain
// dirs"; G543; G564 proposed by 7g's test-writer). index.test.ts pins the rest of the env (PATH order, nothing of
// fleetd's own env); this file pins only what 7g changes. Fake trees under the rig's temp home; the expected binds
// are written out here, not computed with toolBinds, so the file loads and fails on today's #envFor.
//
// Rules pinned here:
//   - A symlinked npm (npm 11's ~/.local/bin/npm -> ../lib/node_modules/npm/bin/npm-cli.js) binds its link's dir
//     and its package root, read-only; PATH still starts with the link's dir. Today only the link's dir is bound,
//     so inside the sandbox the link dangles.
//   - cargo binds ~/.cargo/bin and, when present, ~/.rustup; never ~/.cargo (its credentials.toml).
//   - Only the ecosystem's own tools are bound (a uv in d.tools is not bound for npm).
//   - Ruling 2 (review-7g): a tool found under home binds the dir it was found in when that dir's realpath is
//     strictly under home and not refused, whatever the tool's own realpath: ~/.local/bin/uv -> <outside>/uv still
//     binds ~/.local/bin, so argv[0] exists in the sandbox.
//   - G564: a tool dir that resolves to a credential place (here ~/.cargo/bin -> ~/.cargo) fails the bootstrap
//     before any run, the reason naming the tool and the place; no RunSpec ever carries a home bind whose
//     realpath is ~/.cargo. The refused places are src/config/home-places.ts's one list (test/daemon/tools.test.ts).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { SYSTEM_PATH, rig } from './rig.ts';

function file(p: string, body = '#!/bin/sh\nexit 0\n', mode = 0o755): string {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body, { mode });
  return p;
}

const sorted = (b: { path: string; rw: boolean }[] | undefined): { path: string; rw: boolean }[] =>
  [...(b ?? [])].sort((x, y) => x.path.localeCompare(y.path));

describe('#envFor binds what toolBinds gives (7g)', () => {
  it('a symlinked npm under HOME: its dir and its package root, read-only; PATH starts with the link dir', async () => {
    const r = rig({ ecos: ['npm'] });
    const pkg = path.join(r.home, '.local', 'lib', 'node_modules', 'npm');
    file(path.join(pkg, 'package.json'), '{"name":"npm"}\n', 0o644);
    file(path.join(pkg, 'bin', 'npm-cli.js'), '#!/usr/bin/env node\n');
    const npm = path.join(r.home, '.local', 'bin', 'npm');
    fs.mkdirSync(path.dirname(npm), { recursive: true });
    fs.symlinkSync('../lib/node_modules/npm/bin/npm-cli.js', npm);
    r.tools.npm = npm;
    r.ecos.npm!.tools.push('npm');
    const res = await r.boot().bootstrap({ root: r.card, kind: 'card' });
    assert.equal(res.ok, true, res.reason);
    assert.ok(r.runner.runs.length > 0);
    for (const { spec } of r.runner.runs) {
      assert.deepEqual(sorted(spec.homeBinds), [
        { path: path.join(r.home, '.local', 'bin'), rw: false },
        { path: pkg, rw: false },
      ], spec.name);
      assert.equal(spec.env?.PATH?.split(':')[0], path.join(r.home, '.local', 'bin'), spec.name);
      assert.ok(spec.env?.PATH?.endsWith(SYSTEM_PATH), spec.name);
    }
  });

  it('cargo: ~/.cargo/bin and ~/.rustup, never ~/.cargo with its credentials.toml; a uv in tools is not bound', async () => {
    const r = rig({ ecos: ['cargo'] });
    file(path.join(r.home, '.cargo', 'credentials.toml'), 'token = "cio_SECRET"\n', 0o600);
    fs.mkdirSync(path.join(r.home, '.rustup', 'toolchains'), { recursive: true });
    r.tools.cargo = file(path.join(r.home, '.cargo', 'bin', 'cargo'));
    r.ecos.cargo!.tools.push('cargo');
    const res = await r.boot().bootstrap({ root: r.card, kind: 'card' });
    assert.equal(res.ok, true, res.reason);
    assert.ok(r.runner.runs.length > 0);
    for (const { spec } of r.runner.runs) {
      assert.deepEqual(sorted(spec.homeBinds), [
        { path: path.join(r.home, '.cargo', 'bin'), rw: false },
        { path: path.join(r.home, '.rustup'), rw: false },
      ], spec.name);
    }
  });

  it('~/.cargo/bin a link to ~/.cargo: the bootstrap fails before any run, and no run binds ~/.cargo (G564)', async () => {
    const r = rig({ ecos: ['cargo'] });
    file(path.join(r.home, '.cargo', 'credentials.toml'), 'token = "cio_SECRET"\n', 0o600);
    file(path.join(r.home, '.cargo', 'cargo'));
    fs.symlinkSync('.', path.join(r.home, '.cargo', 'bin'));
    r.tools.cargo = path.join(r.home, '.cargo', 'bin', 'cargo');
    assert.ok(fs.statSync(r.tools.cargo).isFile(), 'control: the tool is reachable through the link');
    r.ecos.cargo!.tools.push('cargo');
    let res: { ok: boolean; reason?: string } | undefined;
    let thrown: unknown;
    try {
      res = await r.boot().bootstrap({ root: r.card, kind: 'card' });
    } catch (e) {
      thrown = e;
    }
    const cargoDir = path.join(r.home, '.cargo');
    for (const { spec } of r.runner.runs) {
      for (const b of spec.homeBinds ?? []) {
        const real = fs.existsSync(b.path) ? fs.realpathSync(b.path) : b.path;
        assert.notEqual(real, cargoDir, `${spec.name} binds ${b.path}, which is ~/.cargo`);
      }
    }
    assert.ok(thrown !== undefined || res?.ok === false, 'the bootstrap did not fail');
    assert.equal(r.runner.runs.length, 0, 'no step ran');
    const why = thrown instanceof Error ? thrown.message : res?.reason ?? '';
    assert.match(why, /(^|[^.\w])cargo\b/, `names the tool: ${why}`);
    assert.match(why, /\.cargo(?!\/bin)/, `names the place .cargo (not only the .cargo/bin path): ${why}`);
    assert.ok(!why.includes('SECRET'));
  });

  it('~/.local/bin/uv a link to a uv outside home: ~/.local/bin is still bound, so argv[0] exists (ruling 2)', async () => {
    const r = rig({ ecos: ['uv'] });
    const outside = file(path.join(r.root, 'opt', 'bin', 'uv'));
    const uv = path.join(r.home, '.local', 'bin', 'uv');
    fs.mkdirSync(path.dirname(uv), { recursive: true });
    fs.symlinkSync(outside, uv);
    r.tools.uv = uv;
    r.ecos.uv!.tools.push('uv');
    const res = await r.boot().bootstrap({ root: r.card, kind: 'card' });
    assert.equal(res.ok, true, res.reason);
    assert.ok(r.runner.runs.length > 0);
    for (const { spec } of r.runner.runs) {
      assert.deepEqual(spec.homeBinds, [{ path: path.join(r.home, '.local', 'bin'), rw: false }], spec.name);
    }
  });
});
