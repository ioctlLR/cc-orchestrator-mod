// Sub-item 3b: the forwarder copy and fleetd's own bubblewrap lines, argv only (STEP-2-PLAN §2.5, §3 "3b",
// §6 G38; DESIGN §6 Sandboxes, §4 Bootstrap "Egress", §12 masked paths). No bwrap runs here: the real runs are
// test/integration/sandbox.int.test.ts.
//
// Seams, in ../../src/sandbox/bwrap.ts (§2.5's sketch plus what it lacks):
//   export const FORWARDER: string;            // absolute path of fleetd/assets/forwarder.mjs, a byte-for-byte copy
//                                              //   of the vendored node_modules/external-subagents/assets/forwarder.mjs
//   export const SANDBOX_PROXY_SOCKET: string; // the fixed in-sandbox path, under the private /run/, where netLine
//                                              //   binds the proxy socket (e.g. /run/fleet/egress.sock)
//   export interface LineSpec {
//     cwd: string; ro: string[]; rw: string[]; homeBinds: { path: string; rw: boolean }[];
//     masked: string[]; env: Record<string, string>; command: string[];
//     home: string;                            // added: the HOME made an empty tmpfs; homeBinds live under it
//   }
//   export interface NetSpec extends LineSpec {
//     proxySocket: string;                     // EgressProxy.open(...).socket (3a), a host path
//     port: number;                            // the in-sandbox loopback port the forwarder listens on
//     node?: string;                           // the node that runs the forwarder; default process.execPath
//   }
//   export function scriptLine(s: LineSpec): string[];
//   export function netLine(s: NetSpec): string[];
// Both return bwrap's arguments without the bwrap binary (argv[0] is the caller's), as ESA's bwrapArgs does.
//
// Pins (G38: "a test pins fleetd's argv against ESA's for the same spec, so a divergence shows"):
//   - Mounts are ESA's, exactly: everything before `--new-session --chdir` equals what the vendored `bwrapArgs`
//     (external-subagents/core) gives for roBinds = [...ro, ...ro homeBinds], rwBinds = [...rw, ...rw homeBinds],
//     the same home and masked. So: the fixed prefix, then binds deduped by destination (a path in both lists is
//     bound writable), nonexistent sources dropped, stable-sorted by destination depth; then the masks, last: a
//     masked dir is `--tmpfs d --remount-ro d` wherever the root or a bind shows it, nothing where a tmpfs
//     (home, /tmp, /run) hides it. netLine's mounts are ESA's with the forwarder file added to roBinds and the
//     proxy socket as `binds: [{ src: proxySocket, dest: SANDBOX_PROXY_SOCKET }]` (so `--ro-bind`; a connect
//     over a read-only bound socket works, probed with bwrap 0.11.1).
//   - Then `--new-session` (no TIOCSTI into the caller's terminal; orchestrator review of 3b), and only it, between
//     ESA's mounts and `--chdir`.
//   - The part of ESA's argv cut off at `--chdir` must be exactly ESA's known tail, `--chdir <cwd> --clearenv
//     (--setenv k v)* -- <node> <forwarder> <port> <socket> -- <command...>`, or the line throws (export
//     esaMounts(argv, want), tested with doctored argv): a flag ESA adds after `--chdir` is never dropped silently.
//   - Every ro, rw and home bind source and the cwd are resolved (realpath) before they are checked and bound
//     (orchestrator review of 3b): a home bind whose target is not strictly under home throws (`~/x -> /` would
//     show the host root); one whose target is under home binds the target; a bind resolving into a mask throws.
//   - Then `--chdir <cwd> --clearenv`, then `--setenv k v` for the given env only (ESA adds PATH, HOME, LANG and
//     TERM from its own process; fleetd adds nothing), then `--` and the command. netLine adds HTTPS_PROXY,
//     https_proxy, HTTP_PROXY and http_proxy, all = http://127.0.0.1:<port> (tools differ in which case they
//     read), and its tail is `-- <node> FORWARDER <port> SANDBOX_PROXY_SOCKET --
//     <command...>`. No NO_PROXY; a given env naming NO_PROXY, HTTPS_PROXY or HTTP_PROXY in any case throws.
//   - Neither line has `--share-net`; scriptLine has no forwarder, no socket bind, no proxy variable.
//   - Fail closed (throws): a non-absolute cwd, ro, rw, homeBinds or masked entry (`~/logins` unexpanded would
//     mask nothing); a homeBinds path not strictly under home; an empty command; a ro, rw or home bind that is a
//     masked path or inside one (as ESA's maskMounts); a masked path that is a file (fleetd's masks are dirs and
//     its line has no empty file to bind over one); for netLine, a non-absolute or missing proxySocket and a port
//     outside 1..65535, and a proxy socket inside a masked dir (no exemption: paths.egressRun is kept outside every
//     mask instead, test/daemon/paths-egress.test.ts). Each throw's message names the offending value.
//   - netLine ro-binds `node` (default process.execPath) at its own path when it lies under `home`, which is
//     otherwise an empty tmpfs; a node outside home gets no bind.
// The implementer may build the mounts by calling core's bwrapArgs and slicing its argv at `--chdir` (that is
// what the parity pins); whatever the build, the rules above hold.

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { bwrapArgs, type SandboxSpec } from 'external-subagents/core';
import { FORWARDER, SANDBOX_PROXY_SOCKET, esaMounts, netLine, scriptLine, type LineSpec } from '../../src/sandbox/bwrap.ts';
import { removeTree } from '../helpers/tmp.ts';

const VENDORED_FORWARDER = path.resolve(import.meta.dirname, '..', '..', '..', 'node_modules', 'external-subagents', 'assets', 'forwarder.mjs');
const NODE = '/usr/bin/node';

/** A tree of real dirs under a fresh dir in /tmp (mountOrder and maskMounts read the filesystem; /tmp, not
 * os.tmpdir(), keeps the sockets inside sun_path's 107 bytes). */
function tree() {
  const root = fs.realpathSync(fs.mkdtempSync('/tmp/fleetd-bwrap-'));
  after(() => removeTree(root));
  // 7g: no G544 place among the fixture's home binds (.cargo and .config would now be refused); .tools/fleet
  // stands in for a masked dir inside a home bind.
  const rel = ['home/.cargo/bin', 'home/.cache/uv', 'home/.tools/fleet', 'wt/node_modules', 'wt/secret', 'proj/out', 'both', 'cfg/inner', 'run/egress'];
  for (const r of rel) fs.mkdirSync(path.join(root, r), { recursive: true });
  fs.writeFileSync(path.join(root, 'wt/secret/token'), 'x');
  fs.writeFileSync(path.join(root, 'afile'), 'x');
  const p = (r: string) => path.join(root, r);
  return { root, home: p('home'), wt: p('wt'), nm: p('wt/node_modules'), secret: p('wt/secret'), proj: p('proj'),
    out: p('proj/out'), both: p('both'), cfg: p('cfg'), inner: p('cfg/inner'), run: p('run'), egress: p('run/egress'),
    cargo: p('home/.cargo/bin'), uv: p('home/.cache/uv'), hcfg: p('home/.tools'), fleetcfg: p('home/.tools/fleet'),
    afile: p('afile'), missing: p('missing') };
}

function spec(t: ReturnType<typeof tree>, o: Partial<LineSpec> = {}): LineSpec {
  return {
    cwd: t.wt, ro: [t.proj, t.nm, t.both, t.missing], rw: [t.wt, t.out, t.both],
    homeBinds: [{ path: t.cargo, rw: false }, { path: t.uv, rw: true }, { path: t.hcfg, rw: false }],
    masked: [t.secret, t.cfg, t.fleetcfg, t.missing], env: { PATH: '/usr/bin:/bin', HOME: t.home, FOO: 'bar' },
    command: ['/usr/bin/true', 'a b'], home: t.home, ...o,
  };
}

/** ESA's argv for the same spec. */
function esa(s: LineSpec, extra: Partial<SandboxSpec> = {}): string[] {
  return bwrapArgs({
    bwrap: 'bwrap', cwd: s.cwd, env: {}, port: 1, socket: '/nonexistent.sock', command: s.command, home: s.home, node: NODE,
    roBinds: [...s.ro, ...s.homeBinds.filter((b) => !b.rw).map((b) => b.path)],
    rwBinds: [...s.rw, ...s.homeBinds.filter((b) => b.rw).map((b) => b.path)],
    masked: s.masked, ...extra,
  });
}

const mounts = (a: string[]) => a.slice(0, a.indexOf('--chdir'));
/** A fleetd line's mounts: before `--chdir`, less the `--new-session` that must sit just before it. */
function ours(a: string[]): string[] {
  const m = mounts(a);
  assert.equal(m.at(-1), '--new-session', '--new-session just before --chdir');
  assert.equal(a.filter((v) => v === '--new-session').length, 1);
  return m.slice(0, -1);
}
function envOf(a: string[]): Record<string, string> {
  const env: Record<string, string> = {};
  const end = a.indexOf('--');
  for (let i = a.indexOf('--clearenv') + 1; i < end; i += 3) {
    assert.equal(a[i], '--setenv', `only --setenv between --clearenv and --, got ${a[i]}`);
    env[a[i + 1]!] = a[i + 2]!;
  }
  return env;
}
const tail = (a: string[]) => a.slice(a.indexOf('--'));
function hasTriple(a: string[], x: string, y: string, z: string): boolean {
  return a.some((v, i) => v === x && a[i + 1] === y && a[i + 2] === z);
}

async function socketAt(p: string): Promise<string> {
  const srv = net.createServer();
  await new Promise<void>((r) => srv.listen(p, r));
  after(() => new Promise<void>((r) => srv.close(() => r())));
  return p;
}

describe('the forwarder copy (G38)', () => {
  it('is fleetd/assets/forwarder.mjs, byte-identical to the vendored ESA copy', () => {
    assert.ok(path.isAbsolute(FORWARDER));
    assert.equal(FORWARDER, path.resolve(import.meta.dirname, '..', '..', 'assets', 'forwarder.mjs'));
    assert.ok(fs.readFileSync(FORWARDER).equals(fs.readFileSync(VENDORED_FORWARDER)), 'diverged from ESA: re-copy it');
  });

  it('binds the proxy socket at a fixed path in the private /run', () => {
    assert.match(SANDBOX_PROXY_SOCKET, /^\/run\/[^\0]+$/);
    assert.equal(path.normalize(SANDBOX_PROXY_SOCKET), SANDBOX_PROXY_SOCKET);
  });
});

describe('scriptLine', () => {
  it('starts with ESA\'s fixed prefix, HOME as an empty tmpfs', () => {
    const t = tree();
    assert.deepEqual(scriptLine(spec(t)).slice(0, 15), [
      '--die-with-parent', '--unshare-all', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc',
      '--tmpfs', '/tmp', '--tmpfs', '/run', '--tmpfs', t.home,
    ]);
  });

  it('mounts exactly as ESA\'s bwrapArgs for the same spec: binds by depth, rw wins, missing dropped, masks last', () => {
    const t = tree();
    const s = spec(t);
    const a = scriptLine(s);
    assert.deepEqual(ours(a), mounts(esa(s)));
    // Spot checks of what that parity means, so a failure reads plainly.
    assert.ok(hasTriple(a, '--bind', t.both, t.both), 'a path in both lists is bound writable');
    assert.ok(!hasTriple(a, '--ro-bind', t.both, t.both));
    assert.ok(!a.includes(t.missing), 'a missing source is dropped, and a missing mask makes no mount');
    assert.ok(a.indexOf(t.nm) > a.indexOf(t.wt) && a.indexOf(t.out) > a.indexOf(t.proj), 'nested binds go on top');
    assert.ok(hasTriple(a, '--ro-bind', t.cargo, t.cargo) && hasTriple(a, '--bind', t.uv, t.uv), 'home binds at their paths');
    for (const m of [t.secret, t.fleetcfg]) {
      assert.ok(hasTriple(a, '--tmpfs', m, '--remount-ro') && a[a.indexOf(m) + 2] === m, `${m} masked inside its bind`);
    }
    if (t.root.startsWith('/tmp/')) assert.ok(!a.includes(t.cfg), 'a masked dir under the /tmp tmpfs, bound by nothing, needs no mount');
    const lastBind = Math.max(...a.map((v, i) => (v === '--bind' || v === '--ro-bind') && i > 2 ? i : -1));
    assert.ok(a.indexOf(t.secret) > lastBind && a.indexOf(t.fleetcfg) > lastBind, 'masks come after every bind');
  });

  it('masks a dir the root bind shows, at its own path (as ESA)', (c) => {
    let dir: string;
    try {
      dir = fs.realpathSync(fs.mkdtempSync('/var/tmp/fleetd-bwrap-'));
    } catch (e) {
      return c.skip(`/var/tmp is not writable: ${(e as Error).message}`);
    }
    after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const t = tree();
    const s = spec(t, { masked: [dir] });
    const a = scriptLine(s);
    assert.deepEqual(ours(a), mounts(esa(s)));
    assert.ok(hasTriple(a, '--tmpfs', dir, '--remount-ro'));
  });

  it('then chdir, clearenv, the given env only, and the command', () => {
    const t = tree();
    const s = spec(t);
    const a = scriptLine(s);
    const e = esa(s);
    const i = a.indexOf('--chdir');
    assert.deepEqual(a.slice(i, i + 3), e.slice(e.indexOf('--chdir'), e.indexOf('--chdir') + 3));
    assert.deepEqual(a.slice(i, i + 3), ['--chdir', t.wt, '--clearenv']);
    assert.deepEqual(envOf(a), s.env);
    assert.deepEqual(tail(a), ['--', '/usr/bin/true', 'a b']);
    assert.deepEqual(envOf(scriptLine(spec(t, { env: {} }))), {}, 'no PATH, HOME, LANG or TERM of its own');
  });

  it('has no network: no --share-net, no forwarder, no socket, no proxy variables', () => {
    const t = tree();
    const a = scriptLine(spec(t));
    assert.ok(!a.includes('--share-net'));
    assert.ok(!a.includes(FORWARDER) && !a.includes(SANDBOX_PROXY_SOCKET));
    assert.ok(!Object.keys(envOf(a)).some((k) => /_proxy$/i.test(k)));
  });

  it('fails closed on relative paths, homeBinds outside home, and an empty command', () => {
    const t = tree();
    // [the value the message must name, the override]
    const bad: Array<[string, Partial<LineSpec>]> = [
      ['rel-cwd-x', { cwd: 'rel-cwd-x' }], ['rel-ro-x', { ro: ['rel-ro-x'] }], ['./rel-rw-x', { rw: ['./rel-rw-x'] }],
      ['~/rel-masked-x', { masked: ['~/rel-masked-x'] }], ['.rel-home-x', { homeBinds: [{ path: '.rel-home-x', rw: false }] }],
      [t.proj, { homeBinds: [{ path: t.proj, rw: false }] }],
      [t.home, { homeBinds: [{ path: t.home, rw: true }] }], ['command', { command: [] }],
    ];
    for (const [value, o] of bad) {
      assert.throws(() => scriptLine(spec(t, o)), (e: Error) => e.message.includes(value), `a message naming ${value}`);
    }
  });

  it('refuses a bind that is a masked path or inside one, and a masked file', () => {
    const t = tree();
    assert.throws(() => scriptLine(spec(t, { ro: [t.inner] })), (e: Error) => e.message.includes(t.cfg));
    assert.throws(() => scriptLine(spec(t, { rw: [t.cfg] })), (e: Error) => e.message.includes(t.cfg));
    assert.throws(() => scriptLine(spec(t, { homeBinds: [{ path: t.fleetcfg, rw: false }] })), (e: Error) => e.message.includes(t.fleetcfg));
    assert.throws(() => scriptLine(spec(t, { masked: [t.afile] })), (e: Error) => e.message.includes(t.afile));
  });

  it('resolves symlinked binds: a home bind out of home throws, one inside binds its target, one into a mask throws', () => {
    const t = tree();
    const out = path.join(t.home, '.probe-hb');
    fs.symlinkSync('/', out);
    for (const rw of [true, false]) {
      assert.throws(() => scriptLine(spec(t, { homeBinds: [{ path: out, rw }] })), (e: Error) => e.message.includes(out) && e.message.includes('resolves to /'));
    }
    const toHomeItself = path.join(t.home, '.probe-self');
    fs.symlinkSync(t.home, toHomeItself);
    assert.throws(() => scriptLine(spec(t, { homeBinds: [{ path: toHomeItself, rw: true }] })), (e: Error) => e.message.includes(toHomeItself));
    const toProj = path.join(t.home, '.probe-proj');
    fs.symlinkSync(t.proj, toProj);
    assert.throws(() => scriptLine(spec(t, { homeBinds: [{ path: toProj, rw: false }] })), (e: Error) => e.message.includes(toProj));

    const link = path.join(t.home, '.uv-link');
    fs.symlinkSync(t.uv, link);
    const a = scriptLine(spec(t, { homeBinds: [{ path: link, rw: true }] }));
    assert.ok(hasTriple(a, '--bind', t.uv, t.uv), 'the target is bound at its own path');
    assert.ok(!a.includes(link), 'the link itself is never a source or destination');

    const wtLink = path.join(t.root, 'wt-link');
    fs.symlinkSync(t.wt, wtLink);
    const b = scriptLine(spec(t, { cwd: wtLink, rw: [wtLink] }));
    assert.ok(hasTriple(b, '--bind', t.wt, t.wt) && !b.includes(wtLink), 'a rw source and the cwd are resolved');
    assert.equal(b[b.indexOf('--chdir') + 1], t.wt);

    const intoMask = path.join(t.root, 'into-mask');
    fs.symlinkSync(t.inner, intoMask);
    assert.throws(() => scriptLine(spec(t, { ro: [intoMask] })), (e: Error) => e.message.includes(t.cfg));
  });

  it('a ro or rw source that resolves to /, home or a parent of home throws (it would cover the home tmpfs)', () => {
    const t = tree();
    const toRoot = path.join(t.root, 'to-root');
    fs.symlinkSync('/', toRoot);
    const toHome = path.join(t.root, 'to-home');
    fs.symlinkSync(t.home, toHome);
    for (const src of [toRoot, toHome, '/', t.home, path.dirname(t.home)]) {
      for (const k of ['ro', 'rw'] as const) {
        assert.throws(() => scriptLine(spec(t, { [k]: [src] })), (e: Error) => e.message.includes(src) && e.message.includes('covers home'), `${k} ${src}`);
      }
    }
  });

  it('starts a new session (no TIOCSTI into the caller\'s terminal)', () => {
    const t = tree();
    const a = scriptLine(spec(t));
    ours(a);
    assert.equal(a[a.indexOf('--chdir') - 1], '--new-session');
  });
});

describe('esaMounts: the cut tail must be exactly ESA\'s known one', () => {
  const want = { cwd: '/w', command: ['/bin/x', 'y'], node: '/n', forwarder: '/f.mjs', port: 1, socket: '/s' };
  const good = ['--ro-bind', '/', '/', '--chdir', '/w', '--clearenv', '--setenv', 'PATH', '/bin', '--setenv', 'TERM', 'dumb',
    '--', '/n', '/f.mjs', '1', '/s', '--', '/bin/x', 'y'];

  it('returns the mounts for the known shape, with or without env', () => {
    assert.deepEqual(esaMounts(good, want), ['--ro-bind', '/', '/']);
    const noEnv = good.filter((_, i) => i < 6 || i > 11);
    assert.deepEqual(esaMounts(noEnv, want), ['--ro-bind', '/', '/']);
  });

  it('throws on any other tail', () => {
    const at = (i: number, ...ins: string[]) => [...good.slice(0, i), ...ins, ...good.slice(i)];
    const doctored: Array<[string, string[]]> = [
      ['no --chdir', good.filter((v) => v !== '--chdir')],
      ['a flag after --chdir <cwd>', at(5, '--new-flag')],
      ['a flag after --clearenv', at(6, '--unsetenv', 'X')],
      ['a flag between the env and --', at(12, '--seccomp', '9')],
      ['a flag after the command separator', at(13, '--cap-add', 'ALL')],
      ['another cwd', good.map((v) => (v === '/w' ? '/other' : v))],
      ['another node', good.map((v) => (v === '/n' ? '/m' : v))],
      ['another forwarder', good.map((v) => (v === '/f.mjs' ? '/g.mjs' : v))],
      ['an extra forwarder argument', at(17, '--verbose')],
      ['a different command', [...good, 'z']],
      ['a cut --setenv', [...good.slice(0, 8)]],
    ];
    for (const [why, argv] of doctored) assert.throws(() => esaMounts(argv, want), /unexpected tail/, why);
  });

  it('holds for what the vendored bwrapArgs gives today', () => {
    const t = tree();
    assert.doesNotThrow(() => scriptLine(spec(t)));
  });
});

describe('netLine', () => {
  async function net1(o: Partial<LineSpec> = {}) {
    const t = tree();
    const sock = await socketAt(path.join(t.egress, 's.sock'));
    const s = { ...spec(t, o), proxySocket: sock, port: 41000, node: NODE };
    return { t, s, a: netLine(s) };
  }

  it('mounts as ESA with the forwarder bound read-only and the socket bound at SANDBOX_PROXY_SOCKET', async () => {
    const { s, a } = await net1();
    const e = esa(s, {
      roBinds: [...s.ro, ...s.homeBinds.filter((b) => !b.rw).map((b) => b.path), FORWARDER],
      binds: [{ src: s.proxySocket, dest: SANDBOX_PROXY_SOCKET }],
    });
    assert.deepEqual(ours(a), mounts(e));
    assert.ok(hasTriple(a, '--ro-bind', FORWARDER, FORWARDER), 'the forwarder is visible though HOME is a tmpfs');
    assert.ok(hasTriple(a, '--ro-bind', s.proxySocket, SANDBOX_PROXY_SOCKET));
    assert.ok(!a.includes('--share-net'));
  });

  it('sets only the given env plus both cases of HTTPS_PROXY and HTTP_PROXY to the forwarder; no NO_PROXY', async () => {
    const { s, a } = await net1();
    const u = 'http://127.0.0.1:41000';
    assert.deepEqual(envOf(a), { ...s.env, HTTPS_PROXY: u, https_proxy: u, HTTP_PROXY: u, http_proxy: u });
  });

  it('runs the command under the forwarder, bridging the port to the in-sandbox socket', async () => {
    const { a } = await net1();
    assert.deepEqual(tail(a), ['--', NODE, FORWARDER, '41000', SANDBOX_PROXY_SOCKET, '--', '/usr/bin/true', 'a b']);
    const t = tree();
    const sock = await socketAt(path.join(t.egress, 'd.sock'));
    const d = netLine({ ...spec(t), proxySocket: sock, port: 41001 });
    assert.equal(tail(d)[1], process.execPath, 'node defaults to this process\'s');
  });

  it('refuses a given proxy variable in any case, a bad port, and a relative or missing socket', async () => {
    const t = tree();
    const sock = await socketAt(path.join(t.egress, 'b.sock'));
    const base = { ...spec(t), proxySocket: sock, port: 41000 };
    for (const k of ['NO_PROXY', 'no_proxy', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'Http_Proxy']) {
      assert.throws(() => netLine({ ...base, env: { ...base.env, [k]: 'http://elsewhere:1' } }), (e: Error) => e.message.includes(k), k);
    }
    for (const port of [0, 65536, 1.5, -1, Number.NaN]) {
      assert.throws(() => netLine({ ...base, port }), (e: Error) => e.message.includes(String(port)), `port ${port}`);
    }
    assert.throws(() => netLine({ ...base, proxySocket: 'run/egress/b.sock' }), (e: Error) => e.message.includes('run/egress/b.sock'));
    const gone = path.join(t.egress, 'gone.sock');
    assert.throws(() => netLine({ ...base, proxySocket: gone }), (e: Error) => e.message.includes(gone));
  });

  it('refuses a proxy socket inside a masked dir, like any bind', async () => {
    const t = tree();
    const sock = await socketAt(path.join(t.egress, 'm.sock'));
    assert.throws(() => netLine({ ...spec(t, { masked: [t.run] }), proxySocket: sock, port: 41000 }), (e: Error) => e.message.includes(t.run));
  });

  it('ro-binds a node that lies under home, and none outside it', async () => {
    const t = tree();
    const node = path.join(t.home, '.nvm', 'bin', 'node');
    fs.mkdirSync(path.dirname(node), { recursive: true });
    fs.writeFileSync(node, '', { mode: 0o755 });
    const sock = await socketAt(path.join(t.egress, 'n.sock'));
    const a = netLine({ ...spec(t), proxySocket: sock, port: 41000, node });
    assert.ok(hasTriple(a, '--ro-bind', node, node), 'the node under the tmpfs HOME is visible');
    assert.equal(tail(a)[1], node);
    assert.ok(a.indexOf(node) < a.indexOf('--chdir'), 'bound among the mounts');
    const b = netLine({ ...spec(t), proxySocket: sock, port: 41001, node: NODE });
    assert.ok(!hasTriple(b, '--ro-bind', NODE, NODE), 'a node outside home needs no bind');
  });
});

describe('7g, G566 defence in depth: a home bind that resolves to a G544 place', () => {
  // The one list is src/config/home-places.ts's homePlaceRefusal (test/daemon/tools.test.ts header); validate()
  // checks each home bind's realpath against it, as it already checks "strictly under home".
  it('~/.cargo/bin a link to ~/.cargo beside credentials.toml: scriptLine throws naming .cargo', () => {
    const t = tree();
    const cargo = path.join(t.root, 'h2', '.cargo');
    fs.mkdirSync(cargo, { recursive: true });
    fs.writeFileSync(path.join(cargo, 'credentials.toml'), 'token = "cio_SECRET"\n');
    fs.symlinkSync('.', path.join(cargo, 'bin'));
    const home = path.join(t.root, 'h2');
    const s = spec(t, { home, env: { PATH: '/usr/bin:/bin' }, homeBinds: [{ path: path.join(cargo, 'bin'), rw: false }] });
    assert.throws(() => scriptLine(s), (e: Error) => /\.cargo(?!\/bin)/.test(e.message) && !e.message.includes('SECRET'));
    // control: the same with a real dir is bound
    const t2 = tree();
    const real = path.join(t2.root, 'h2', '.cargo', 'bin');
    fs.mkdirSync(real, { recursive: true });
    const a = scriptLine(spec(t2, { home: path.join(t2.root, 'h2'), homeBinds: [{ path: real, rw: false }] }));
    assert.ok(hasTriple(a, '--ro-bind', real, real));
  });

  it("fleetd's own roots (state dir under ~/.cache/fleet) are exempt; a ~/.ssh bind still throws (review-7g impl try 1)", () => {
    const t = tree();
    const state = path.join(t.home, '.cache', 'fleet');
    const wt = path.join(state, 'workers', '1', '1', '0');
    fs.mkdirSync(wt, { recursive: true });
    const ssh = path.join(t.home, '.ssh');
    fs.mkdirSync(ssh);
    assert.throws(() => scriptLine(spec(t, { homeBinds: [{ path: wt, rw: true }] })), (e: Error) => e.message.includes('.cache/fleet'),
      'control: without own the state dir is refused');
    const a = scriptLine(spec(t, { own: [state], homeBinds: [{ path: wt, rw: true }] }));
    assert.ok(hasTriple(a, '--bind', wt, wt));
    assert.throws(() => scriptLine(spec(t, { own: [state], homeBinds: [{ path: wt, rw: true }, { path: ssh, rw: false }] })),
      (e: Error) => e.message.includes('.ssh'));
  });

  it('a home bind straight at a G544 place throws too (~/.ssh)', () => {
    const t = tree();
    const ssh = path.join(t.home, '.ssh');
    fs.mkdirSync(ssh);
    assert.throws(() => scriptLine(spec(t, { homeBinds: [{ path: ssh, rw: false }] })), (e: Error) => e.message.includes('.ssh'));
  });
});
