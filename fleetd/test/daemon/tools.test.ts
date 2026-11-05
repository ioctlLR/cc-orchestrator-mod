// 7g, toolchains in `fleet`'s home (STEP-7-PLAN §2.4, §3 7g; DESIGN §2b Deploy "Toolchains … installed in
// `fleet`'s home", §4 Bootstrap npm >= 11.10, §6 "the sandbox's $HOME is a tmpfs of only the declared toolchain
// dirs"; G420, G543, G544). Fake homes under temp dirs only; the host's own /usr/bin is never relied on for an
// answer (a fake system dir stands in for it).
//
// Seam (src/daemon/tools.ts):
//   export function toolDirs(home: string): string[];
//     // exactly [<home>/.local/bin, <home>/.cargo/bin, '/usr/local/bin', '/usr/bin', '/bin']
//   export function fleetTools(home: string, dirs?: readonly string[]): Tools;   // dirs default toolDirs(home)
//     // first executable regular file per tool in dirs order, the found path unresolved (as now); node = process.execPath
//   export function toolBinds(home: string, tools: Tools): { path: string; rw: false }[];
//   export function fleetToolchains(tools: Tools, dirs?: readonly string[]): FleetToolchains;   // G565, below
// wire.ts:447 changes to fleetTools(os.homedir()) and fleetToolchains(tools, toolDirs(os.homedir())).
//
// Rules pinned here:
//   - Lookup: home dirs first, then today's three; nothing in home gives today's answers [G543; G420].
//   - Binds [STEP-7-PLAN §3 7g; G543; review-7g rulings 2 and 4]. A tool found outside home binds nothing.
//     A tool found under home binds the dir it was found in, decided by that DIR's realpath (strictly under
//     home and refused by nothing below -> bound), so a ~/.local/bin/uv -> /usr/bin/uv still has argv[0]
//     inside the sandbox. The tool's own realpath only adds binds, when it is strictly under home:
//       any tool whose realpath lies under <home>/…/node_modules/<name>/ -> that package root (npm, pnpm, yarn);
//       uv    -> <home>/.local/share/uv/python if it exists;
//       cargo -> <home>/.rustup if it exists.
//     Each path once, all rw: false. Never <home>, <home>/.local, <home>/.local/lib, <home>/.local/share or
//     <home>/.cargo, and never a package root guessed from a stray package.json above the tool.
//   - G564 (proposed by 7g's test-writer, kept by review-7g): every bind is judged by its realpath, since the
//     sandbox mounts the resolved source. When a bind the rules above would emit resolves to home or an ancestor
//     of home, or outside home (a found dir that is a link out of home: ruling, review-7g try 2), or
//     to a refused place, toolBinds throws, naming the tool and the place (a dropped bind would only break the
//     tool later, without the reason). So does a tool whose own realpath lies in a refused place, whatever its
//     binds (~/.local/bin/uv -> ~/.ssh/uv; npm through a package root linked into ~/.ssh).
//   - The refused places are G544's, extended by G568, and live in ONE module that schemas.ts's homeBindPath,
//     toolBinds, the EsaBackend's launch check and bwrap.ts's validate all import: src/config/home-places.ts,
//     `export function homePlaceRefusal(rel: string, o?: { writable?: boolean }): string | undefined` (rel:
//     normalized, relative to home; returns the place to name, or undefined). The list: .ssh .gnupg .config
//     .claude .pi .aws .kube .docker run logins projects .cache/fleet .local/share/fleet .claude.json
//     .local/share/keyrings .vault-token .yarnrc.yml .gitconfig, each with descendants and ancestors; exactly
//     .cargo and exactly .local/share/uv; a last segment credentials, credentials.toml, .npmrc, .netrc,
//     .git-credentials or .pypirc. With writable, also G567's toolchain places with descendants and ancestors (hardening.test.ts).
//   - A tool path whose file is absent (the bootstrap rig's uv) is not an error: its dir binds as given.
//   - G565 (proposed): fleetToolchains finds rustup and rustc in the same dirs as fleetTools (a rustup install
//     lives in ~/.cargo/bin), not in today's fixed TOOL_DIRS.
//
// Until toolDirs and toolBinds exist this file fails to import.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fleetToolchains, fleetTools, toolBinds, toolDirs } from '../../src/daemon/tools.ts';
import type { Tools } from '../../src/runners/bootstrap/eco.ts';
import { tmpDir } from '../helpers/tmp.ts';

/** A fresh fake home and a fake system bin dir, both real paths. */
function setup(): { home: string; sys: string } {
  const root = fs.realpathSync(tmpDir('fleetd-7g-'));
  const home = path.join(root, 'home');
  const sys = path.join(root, 'sys', 'bin');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(sys, { recursive: true });
  return { home, sys };
}

function file(p: string, body = '#!/bin/sh\nexit 0\n', mode = 0o755): string {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body, { mode });
  return p;
}

function link(target: string, at: string): string {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.symlinkSync(target, at);
  return at;
}

/** npm 11's own layout: <home>/.local/bin/npm -> ../lib/node_modules/npm/bin/npm-cli.js. */
function npmTree(home: string): string {
  const pkg = path.join(home, '.local', 'lib', 'node_modules', 'npm');
  file(path.join(pkg, 'package.json'), '{"name":"npm","version":"11.21.1"}\n', 0o644);
  file(path.join(pkg, 'bin', 'npm-cli.js'), '#!/usr/bin/env node\n');
  return link('../lib/node_modules/npm/bin/npm-cli.js', path.join(home, '.local', 'bin', 'npm'));
}

/** Secrets a wrong bind would expose: each a file a test can name. */
function canaries(home: string): void {
  file(path.join(home, '.npmrc'), '//registry.npmjs.org/:_authToken=npm_SECRET\n', 0o600);
  file(path.join(home, '.cargo', 'credentials.toml'), '[registry]\ntoken = "cio_SECRET"\n', 0o600);
  file(path.join(home, '.local', 'share', 'fleet', 'current', 'RELEASE.json'), '{}\n', 0o644);
  file(path.join(home, '.ssh', 'id_ed25519'), 'SECRET\n', 0o600);
  file(path.join(home, '.config', 'gh', 'hosts.yml'), 'oauth_token: gho_SECRET\n', 0o600);
}

const h = (home: string, ...p: string[]): string => path.join(home, ...p);
const paths = (b: { path: string }[]): string[] => b.map((x) => x.path).sort();

/** Refused for a bind, by realpath (G544 as STEP-7-PLAN §6 lists it, plus home and above). */
const PLACES = ['.ssh', '.gnupg', '.config', '.claude', '.pi', '.aws', '.kube', '.docker', 'run', 'logins', 'projects',
  '.cache/fleet', '.local/share/fleet', '.claude.json', '.local/share/keyrings', '.vault-token', '.yarnrc.yml', '.gitconfig'];
const NAMES = ['credentials', 'credentials.toml', '.npmrc', '.netrc', '.git-credentials', '.pypirc'];
function assertSafe(home: string, binds: { path: string; rw: boolean }[]): void {
  assert.equal(new Set(binds.map((b) => b.path)).size, binds.length, 'each path once');
  for (const b of binds) {
    assert.equal(b.rw, false, `${b.path} is read-only`);
    assert.ok(path.isAbsolute(b.path) && !b.path.split(path.sep).includes('..'), `${b.path} is absolute, no ..`);
    const r = fs.existsSync(b.path) ? fs.realpathSync(b.path) : b.path;
    const rel = path.relative(home, r);
    assert.ok(rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel), `${b.path} (${r}) strictly under home`);
    const segs = rel.split(path.sep);
    assert.ok(rel !== '.cargo' && rel !== path.join('.local', 'share', 'uv'), `${b.path} is .cargo or .local/share/uv`);
    assert.ok(!NAMES.includes(segs.at(-1)!), `${b.path} is a credentials file`);
    for (const pl of PLACES) {
      const under = rel === pl || rel.startsWith(pl + path.sep);
      const above = pl.startsWith(rel + path.sep);
      assert.ok(!under && !above, `${b.path} (${rel}) is, is under or is above ${pl}`);
    }
  }
}

describe('toolDirs and lookup (G543)', () => {
  it("toolDirs: fleet's home dirs, then today's three", () => {
    const { home } = setup();
    assert.deepEqual(toolDirs(home), [h(home, '.local', 'bin'), h(home, '.cargo', 'bin'), '/usr/local/bin', '/usr/bin', '/bin']);
  });

  it('a symlinked npm in ~/.local/bin beats a system npm; the found path is returned unresolved', () => {
    const { home, sys } = setup();
    file(path.join(sys, 'npm'));
    const npm = npmTree(home);
    const dirs = [...toolDirs(home).slice(0, 2), sys];
    assert.equal(fleetTools(home, dirs).npm, npm);
    // control: without the home dirs the system one answers, so the order is what decided it
    assert.equal(fleetTools(home, [sys]).npm, path.join(sys, 'npm'));
  });

  it('cargo in ~/.cargo/bin and uv in ~/.local/bin are found ahead of the system ones', () => {
    const { home, sys } = setup();
    file(path.join(sys, 'cargo'));
    file(path.join(sys, 'uv'));
    const cargo = file(h(home, '.cargo', 'bin', 'cargo'));
    const uv = file(h(home, '.local', 'bin', 'uv'));
    const t = fleetTools(home, [...toolDirs(home).slice(0, 2), sys]);
    assert.equal(t.cargo, cargo);
    assert.equal(t.uv, uv);
    assert.equal(t.node, process.execPath);
  });

  it('the default dirs are toolDirs(home): a home tool is found without passing dirs', () => {
    const { home } = setup();
    const uv = file(h(home, '.local', 'bin', 'uv'));
    assert.equal(fleetTools(home).uv, uv);
  });

  it('a non-executable file in home is skipped, as now', () => {
    const { home, sys } = setup();
    file(path.join(sys, 'uv'));
    file(h(home, '.local', 'bin', 'uv'), 'x', 0o644);
    assert.equal(fleetTools(home, [...toolDirs(home).slice(0, 2), sys]).uv, path.join(sys, 'uv'));
  });

  it("nothing in home: today's /usr/local/bin, /usr/bin, /bin answers, unchanged", () => {
    const { home } = setup();
    assert.deepEqual(fleetTools(home), fleetTools(home, ['/usr/local/bin', '/usr/bin', '/bin']));
  });
});

describe('toolBinds: what each tool binds (G543)', () => {
  it('npm: ~/.local/bin and the package root of its realpath, never ~/.local or ~/.local/lib', () => {
    const { home } = setup();
    canaries(home);
    const binds = toolBinds(home, { npm: npmTree(home) });
    assert.deepEqual(paths(binds), [h(home, '.local', 'bin'), h(home, '.local', 'lib', 'node_modules', 'npm')]);
    assertSafe(home, binds);
  });

  it('a stray package.json above a plain npm is not taken for its package root', () => {
    const { home } = setup();
    file(h(home, 'package.json'), '{}\n', 0o644);
    file(h(home, '.local', 'package.json'), '{}\n', 0o644);
    file(h(home, '.local', 'bin', 'package.json'), '{}\n', 0o644);
    const npm = file(h(home, '.local', 'bin', 'npm'));
    const binds = toolBinds(home, { npm });
    assert.deepEqual(paths(binds), [h(home, '.local', 'bin')]);
    assertSafe(home, binds);
  });

  it('cargo: ~/.cargo/bin, and ~/.rustup only when it exists; never ~/.cargo with its credentials.toml', () => {
    const { home } = setup();
    canaries(home);
    const cargo = file(h(home, '.cargo', 'bin', 'cargo'));
    assert.deepEqual(paths(toolBinds(home, { cargo })), [h(home, '.cargo', 'bin')]);
    fs.mkdirSync(h(home, '.rustup', 'toolchains'), { recursive: true });
    const binds = toolBinds(home, { cargo });
    assert.deepEqual(paths(binds), [h(home, '.cargo', 'bin'), h(home, '.rustup')]);
    assertSafe(home, binds);
  });

  it("uv: ~/.local/bin, and uv's managed Pythons only when present; never ~/.local/share (fleet's release is there)", () => {
    const { home } = setup();
    canaries(home);
    const uv = file(h(home, '.local', 'bin', 'uv'));
    assert.deepEqual(paths(toolBinds(home, { uv })), [h(home, '.local', 'bin')]);
    fs.mkdirSync(h(home, '.local', 'share', 'uv', 'python', 'cpython-3.14.4'), { recursive: true });
    const binds = toolBinds(home, { uv });
    assert.deepEqual(paths(binds), [h(home, '.local', 'bin'), h(home, '.local', 'share', 'uv', 'python')]);
    assertSafe(home, binds);
  });

  it('npm and uv in the same dir: the dir once; every bind read-only', () => {
    const { home } = setup();
    const binds = toolBinds(home, { npm: npmTree(home), uv: file(h(home, '.local', 'bin', 'uv')) });
    assert.equal(binds.filter((b) => b.path === h(home, '.local', 'bin')).length, 1);
    assert.ok(binds.every((b) => b.rw === false));
    assertSafe(home, binds);
  });

  it('a tool outside home binds nothing, even with home-like names in its path', () => {
    const { home, sys } = setup();
    const npmPkg = path.join(sys, '..', 'lib', 'node_modules', 'npm');
    file(path.join(npmPkg, 'bin', 'npm-cli.js'));
    link(path.join(npmPkg, 'bin', 'npm-cli.js'), path.join(sys, 'npm'));
    assert.deepEqual(toolBinds(home, { npm: path.join(sys, 'npm'), uv: file(path.join(sys, 'uv')), node: process.execPath }), []);
  });

  it('a home link whose realpath is outside home binds the dir it was found in, and nothing outside home (ruling 2)', () => {
    const { home, sys } = setup();
    const npmPkg = path.join(sys, '..', 'lib', 'node_modules', 'npm');
    file(path.join(npmPkg, 'package.json'), '{}\n', 0o644);
    file(path.join(npmPkg, 'bin', 'npm-cli.js'));
    const npm = link(path.join(npmPkg, 'bin', 'npm-cli.js'), h(home, '.local', 'bin', 'npm'));
    const uv = link(file(path.join(sys, 'uv')), h(home, '.local', 'bin', 'uv'));
    assert.deepEqual(toolBinds(home, { npm, uv }), [{ path: h(home, '.local', 'bin'), rw: false }]);
  });

  it('pnpm installed by npm: ~/.local/bin and its package root (ruling 4)', () => {
    const { home } = setup();
    canaries(home);
    const pkg = h(home, '.local', 'lib', 'node_modules', 'pnpm');
    file(path.join(pkg, 'package.json'), '{"name":"pnpm"}\n', 0o644);
    file(path.join(pkg, 'bin', 'pnpm.cjs'), '#!/usr/bin/env node\n');
    const pnpm = link('../lib/node_modules/pnpm/bin/pnpm.cjs', h(home, '.local', 'bin', 'pnpm'));
    const binds = toolBinds(home, { pnpm });
    assert.deepEqual(paths(binds), [h(home, '.local', 'bin'), pkg]);
    assertSafe(home, binds);
  });

  it('a scoped package: its root is node_modules/@scope/name, not node_modules/@scope (7g review, item 2)', () => {
    const { home } = setup();
    canaries(home);
    const scope = h(home, '.local', 'lib', 'node_modules', '@acme');
    file(path.join(scope, 'other', 'package.json'), '{}\n', 0o644);
    const pkg = path.join(scope, 'pnpm');
    file(path.join(pkg, 'package.json'), '{"name":"@acme/pnpm"}\n', 0o644);
    file(path.join(pkg, 'bin', 'pnpm.cjs'), '#!/usr/bin/env node\n');
    const pnpm = link('../lib/node_modules/@acme/pnpm/bin/pnpm.cjs', h(home, '.local', 'bin', 'pnpm'));
    const binds = toolBinds(home, { pnpm });
    assert.deepEqual(paths(binds), [h(home, '.local', 'bin'), pkg]);
    assertSafe(home, binds);
  });

  it('a ~/.local/bin or ~/.cargo/bin that is itself a link outside home throws, naming the dir', () => {
    const { home, sys } = setup();
    file(path.join(sys, 'uv'));
    file(path.join(sys, 'cargo'));
    fs.mkdirSync(h(home, '.local'), { recursive: true });
    fs.mkdirSync(h(home, '.cargo'), { recursive: true });
    link(sys, h(home, '.local', 'bin'));
    link(sys, h(home, '.cargo', 'bin'));
    for (const [k, dir] of [['uv', '.local/bin'], ['cargo', '.cargo/bin']] as const) {
      assert.throws(() => toolBinds(home, { [k]: `${home}/${dir}/${k}` }), (e: Error) => e.message.includes(dir), `${k}: names ${dir}`);
    }
  });

  it('a lexical .. in a tool path never reaches a bind', () => {
    const { home } = setup();
    file(h(home, '.local', 'bin', 'uv'));
    const binds = toolBinds(home, { uv: `${home}/.local/bin/../bin/uv` });
    assert.deepEqual(paths(binds), [h(home, '.local', 'bin')]);
    assertSafe(home, binds);
  });

  it("a tool path with no file behind it binds its dir as given (the bootstrap rig's uv)", () => {
    const { home } = setup();
    assert.deepEqual(toolBinds(home, { uv: h(home, '.local', 'bin', 'uv') }), [{ path: h(home, '.local', 'bin'), rw: false }]);
  });
});

describe('toolBinds: a bind that would expose a secret throws, naming the tool and the place (G564, G544)', () => {
  /** The call throws, and its message names every string in `names`. */
  function refuses(home: string, tools: Tools, names: string[]): void {
    let binds: unknown;
    try {
      binds = toolBinds(home, tools);
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      const [tool, ...places] = names;
      assert.match(m, new RegExp(`(^|[^.\\w])${tool}\\b`), `message names the tool ${tool}: ${m}`);
      for (const n of places) assert.ok(m.includes(n), `message names ${n}: ${m}`);
      assert.ok(!m.includes('SECRET'), 'no file content in the message');
      return;
    }
    assert.fail(`toolBinds returned ${JSON.stringify(binds)} instead of throwing`);
  }

  it("npm linked into ~/.ssh: its package root would be under .ssh", () => {
    const { home } = setup();
    canaries(home);
    const pkg = h(home, '.ssh', 'lib', 'node_modules', 'npm');
    file(path.join(pkg, 'package.json'), '{}\n', 0o644);
    file(path.join(pkg, 'bin', 'npm-cli.js'));
    const npm = link(path.join(pkg, 'bin', 'npm-cli.js'), h(home, '.local', 'bin', 'npm'));
    refuses(home, { npm }, ['npm', '.ssh']);
  });

  it('a tool linking into ~/.ssh with otherwise clean binds (~/.local/bin/uv -> ~/.ssh/uv)', () => {
    const { home } = setup();
    canaries(home);
    file(h(home, '.ssh', 'uv'));
    const uv = link(h(home, '.ssh', 'uv'), h(home, '.local', 'bin', 'uv'));
    refuses(home, { uv }, ['uv', '.ssh']);
  });

  it('a package root that is itself a link to ~/.ssh', () => {
    const { home } = setup();
    canaries(home);
    file(h(home, '.ssh', 'package.json'), '{}\n', 0o644);
    file(h(home, '.ssh', 'bin', 'npm-cli.js'));
    link(h(home, '.ssh'), h(home, '.local', 'lib', 'node_modules', 'npm'));
    const npm = link('../lib/node_modules/npm/bin/npm-cli.js', h(home, '.local', 'bin', 'npm'));
    refuses(home, { npm }, ['npm', '.ssh']);
  });

  it('~/.cargo/bin a link to ~/.cargo: binding it would show credentials.toml', () => {
    const { home } = setup();
    canaries(home);
    file(h(home, '.cargo', 'cargo'));
    link('.', h(home, '.cargo', 'bin'));
    const cargo = h(home, '.cargo', 'bin', 'cargo');
    assert.ok(fs.statSync(cargo).isFile(), 'control: the tool is found through the link');
    refuses(home, { cargo }, ['cargo', '.cargo']);
  });

  it('~/.local/bin a link into ~/.config/gh', () => {
    const { home } = setup();
    canaries(home);
    file(h(home, '.config', 'gh', 'uv'));
    link(h(home, '.config', 'gh'), h(home, '.local', 'bin'));
    refuses(home, { uv: h(home, '.local', 'bin', 'uv') }, ['uv', '.config']);
  });

  it('~/.local/bin a link to home itself', () => {
    const { home } = setup();
    file(h(home, 'uv'));
    fs.mkdirSync(h(home, '.local'));
    link('..', h(home, '.local', 'bin'));
    refuses(home, { uv: h(home, '.local', 'bin', 'uv') }, ['uv']);
  });

  it('~/.local/bin a link to ~/.local (the ancestor of the release dir)', () => {
    const { home } = setup();
    canaries(home);
    file(h(home, '.local', 'uv'));
    link('.', h(home, '.local', 'bin'));
    refuses(home, { uv: h(home, '.local', 'bin', 'uv') }, ['uv', '.local']);
  });

  it("uv's managed Pythons a link to fleet's release dir", () => {
    const { home } = setup();
    canaries(home);
    fs.mkdirSync(h(home, '.local', 'share', 'uv'), { recursive: true });
    link(h(home, '.local', 'share', 'fleet'), h(home, '.local', 'share', 'uv', 'python'));
    refuses(home, { uv: file(h(home, '.local', 'bin', 'uv')) }, ['uv', '.local/share/fleet']);
  });

  it('~/.rustup a link to ~/.cargo', () => {
    const { home } = setup();
    canaries(home);
    link(h(home, '.cargo'), h(home, '.rustup'));
    refuses(home, { cargo: file(h(home, '.cargo', 'bin', 'cargo')) }, ['cargo', '.cargo']);
  });

  it('a lexical .. that lands in ~/.ssh', () => {
    const { home } = setup();
    canaries(home);
    file(h(home, '.ssh', 'uv'));
    fs.mkdirSync(h(home, '.local', 'bin'), { recursive: true });
    refuses(home, { uv: `${home}/.local/bin/../../.ssh/uv` }, ['uv', '.ssh']);
  });

  it('a dir that cannot be resolved (EACCES) is refused, never judged as absent (review-7g impl try 1)', { skip: process.getuid?.() === 0 }, () => {
    const { home } = setup();
    file(h(home, '.local', 'bin', 'sub', 'uv'));
    fs.chmodSync(h(home, '.local', 'bin'), 0o000);
    try {
      refuses(home, { uv: h(home, '.local', 'bin', 'sub', 'uv') }, ['uv', 'EACCES']);
    } finally {
      fs.chmodSync(h(home, '.local', 'bin'), 0o755);
    }
  });

  it('a tool dir whose last segment is a credentials name', () => {
    const { home } = setup();
    file(h(home, '.local', 'bin', 'credentials', 'uv'));
    refuses(home, { uv: h(home, '.local', 'bin', 'credentials', 'uv') }, ['uv', 'credentials']);
  });
});

describe('fleetToolchains finds rustup in the same dirs (G565)', () => {
  it("a rustup in ~/.cargo/bin answers the rust toolchains", () => {
    const { home } = setup();
    file(h(home, '.cargo', 'bin', 'rustup'),
      "#!/bin/sh\nprintf 'stable-x86_64-unknown-linux-gnu (default)\\n1.90.0-x86_64-unknown-linux-gnu\\n'\n");
    const tc = fleetToolchains(fleetTools(home, toolDirs(home)), toolDirs(home));
    assert.deepEqual(tc.rust, ['stable', '1.90.0']);
  });
});
