// fleetd's own bubblewrap lines (STEP-2-PLAN §2.5, §3 "3b", G38; DESIGN §6 Sandboxes, §4 Bootstrap "Egress").
//
// scriptLine: a script run with no network at all. netLine: the same, plus the egress proxy's socket bound at
// SANDBOX_PROXY_SOCKET and the forwarder bridging 127.0.0.1:<port> to it, HTTPS_PROXY/HTTP_PROXY pointing there.
//
// The mounts are ESA's by construction: core's bwrapArgs builds them and its argv is cut at `--chdir`; the part
// cut off must be exactly ESA's known tail (esaMounts), so a flag ESA adds after `--chdir` is never dropped
// silently. fleetd then writes its own tail: `--new-session` (no TIOCSTI into the caller's terminal), `--chdir`,
// `--clearenv`, the given env only, the command. ESA's tail always runs the forwarder and adds PATH, HOME, LANG and
// TERM from this process, which a script run must not get.
// Every bind source and the cwd are resolved (realpath) before anything is checked or bound: bwrap follows a
// symlinked source, so a home bind `~/x -> /` would otherwise show the host root, writable if asked.
// Both return bwrap's arguments without the binary, as bwrapArgs does.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bwrapArgs } from 'external-subagents/core';
import { bindRefusal } from '../config/home-places.ts';

/** fleetd's committed copy of ESA's assets/forwarder.mjs (G38), byte-identical; bound read-only by netLine. */
export const FORWARDER = path.resolve(import.meta.dirname, '..', '..', 'assets', 'forwarder.mjs');

/** Where netLine binds the egress proxy's socket inside the sandbox: under the private /run tmpfs. */
export const SANDBOX_PROXY_SOCKET = '/run/fleet/egress.sock';

/** ESA's own forwarder, which its bwrapArgs names in the tail esaMounts cuts off (core does not export it, R18). */
const ESA_FORWARDER = fileURLToPath(new URL('../assets/forwarder.mjs', import.meta.resolve('external-subagents/core')));
/** Placeholders for the parts of ESA's tail fleetd discards; esaMounts expects them back exactly. */
const CUT = { node: '/fleetd-cut/node', port: 1, socket: '/fleetd-cut/socket' } as const;

export interface LineSpec {
  cwd: string;
  ro: string[];
  rw: string[];
  /** Paths under `home` to show (the home itself is an empty tmpfs). */
  homeBinds: { path: string; rw: boolean }[];
  /** Dirs shown empty wherever the sandbox would show them. */
  masked: string[];
  /** The whole environment inside: nothing is added. */
  env: Record<string, string>;
  command: string[];
  /** The HOME made an empty tmpfs. */
  home: string;
  /** fleetd's own roots (its state dir, clones, release): a home bind at or under one is fleetd's, not judged by
   * home-places' list (G566); every other home bind is. */
  own?: string[];
  /**
   * Dirs made an empty tmpfs among the mounts, before every bind inside them, so a read-only dir bound inside
   * lands on top (G143's cache layout, G220). A missing one is skipped; one that is or covers the cwd, an rw
   * bind or the home is refused.
   */
  tmpfs?: string[];
}

export interface NetSpec extends LineSpec {
  /** EgressProxy.open(...).socket, a host path. */
  proxySocket: string;
  /** The in-sandbox loopback port the forwarder listens on. */
  port: number;
  /** The node that runs the forwarder; default process.execPath. */
  node?: string;
}

const PROXY_VAR = /^(no|https?)_proxy$/i;

function within(p: string, root: string): boolean {
  return p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/** The path with every symlink resolved; as given (normalized) when it does not exist, so mountOrder drops it. */
function real(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function absolute(what: string, p: string): void {
  if (!path.isAbsolute(p)) throw new Error(`sandbox ${what} ${JSON.stringify(p)} is not an absolute path`);
}

/** Checks the spec and returns it with the cwd and every bind source resolved. */
function validate(s: LineSpec): LineSpec {
  absolute('cwd', s.cwd);
  absolute('home', s.home);
  for (const p of s.ro) absolute('ro bind', p);
  for (const p of s.rw) absolute('rw bind', p);
  const home = path.resolve(s.home);
  const homes = [home, real(home)];
  const own = (s.own ?? []).map((o) => { absolute('own root', o); return real(o); });
  // A ro/rw source that resolves to `/`, home or a parent of home would cover the home tmpfs (and the host).
  const source = (what: string, p: string): string => {
    const r = real(p);
    if (homes.some((h) => r === h || within(h, r))) throw new Error(`sandbox ${what} ${p} resolves to ${r}, which covers home ${s.home}`);
    return r;
  };
  const homeBinds = s.homeBinds.map((b) => {
    absolute('home bind', b.path);
    const p = path.resolve(b.path);
    if (p === home || !within(p, home)) throw new Error(`sandbox home bind ${b.path} is not strictly under home ${s.home}`);
    const r = real(p);
    if (!homes.some((h) => r !== h && within(r, h))) {
      throw new Error(`sandbox home bind ${b.path} resolves to ${r}, which is not strictly under home ${s.home}`);
    }
    // G566: defence in depth behind toolBinds and the load-time check, against the same list.
    if (own.some((o) => within(r, o))) return { path: r, rw: b.rw };
    const why = bindRefusal(homes.find((h) => within(r, h))!, r, { writable: b.rw });
    if (why !== undefined) throw new Error(`sandbox home bind ${b.path}: ${why}`);
    return { path: r, rw: b.rw };
  });
  for (const m of s.masked) {
    absolute('masked path', m);
    let st: fs.Stats;
    try {
      st = fs.statSync(m);
    } catch {
      continue; // nothing there, nothing to hide
    }
    // fleetd's masks are dirs; its line has no empty file to bind over a masked file.
    if (!st.isDirectory()) throw new Error(`sandbox masked path ${m} is not a directory`);
  }
  if (s.command.length === 0) throw new Error('sandbox command is empty');
  const cwd = real(s.cwd);
  const rw = s.rw.map((p) => source('rw bind', p));
  // A tmpfs that is or covers the cwd, a writable bind or the home would hide them (G220).
  const tmpfs = (s.tmpfs ?? []).map((t) => {
    absolute('tmpfs', t);
    const r = real(t);
    const hidden = [['cwd', cwd], ...rw.map((p) => ['rw bind', p]), ...homeBinds.filter((b) => b.rw).map((b) => ['rw home bind', b.path]),
      ...homes.map((h) => ['home', h])];
    for (const [what, p] of hidden) if (within(p!, r)) throw new Error(`sandbox tmpfs ${t} (${r}) is or covers the ${what} ${p}`);
    return r;
  });
  // A resolved bind inside a mask is refused by ESA's maskMounts (it resolves the masks too).
  return { ...s, cwd, ro: s.ro.map((p) => source('ro bind', p)), rw, homeBinds, ...(s.tmpfs !== undefined ? { tmpfs } : {}) };
}

/** How many arguments each mount flag ESA's bwrapArgs emits takes. */
const ARITY: Readonly<Record<string, number>> = {
  '--die-with-parent': 0, '--unshare-all': 0, '--share-net': 0, '--unshare-user-try': 0, '--new-session': 0,
  '--ro-bind': 2, '--bind': 2, '--dev-bind': 2, '--ro-bind-try': 2, '--bind-try': 2, '--symlink': 2,
  '--dev': 1, '--proc': 1, '--tmpfs': 1, '--remount-ro': 1, '--dir': 1, '--mqueue': 1,
};
const BINDS = new Set(['--ro-bind', '--bind', '--dev-bind', '--ro-bind-try', '--bind-try', '--symlink']);

/**
 * ESA's mounts with each existing tmpfs dir added just before the first bind whose destination is inside it
 * (binds come depth-sorted, so every later bind inside it lands on top too); after all the mounts when none is.
 */
function withTmpfs(mountArgv: string[], tmpfs: readonly string[] | undefined): string[] {
  const dirs = (tmpfs ?? []).filter((t) => fs.existsSync(t));
  if (dirs.length === 0) return mountArgv;
  const ops: { at: number; flag: string; dest?: string }[] = [];
  for (let i = 0; i < mountArgv.length;) {
    const flag = mountArgv[i]!;
    const n = ARITY[flag];
    if (n === undefined) throw new Error(`bwrapArgs gave a mount flag fleetd does not know: ${flag}`);
    ops.push({ at: i, flag, ...(n > 0 ? { dest: mountArgv[i + n] } : {}) });
    i += 1 + n;
  }
  const firstInside = (t: string) => ops.find((o) => BINDS.has(o.flag) && o.dest !== undefined && within(o.dest, t))?.at ?? mountArgv.length;
  // A tmpfs goes no later than any tmpfs inside it, and before it at the same place (outer first).
  const depth = (p: string) => p.split(path.sep).filter(Boolean).length;
  const inserts = dirs.map((t) => ({ t, at: Math.min(...dirs.filter((u) => within(u, t)).map(firstInside)) }))
    .sort((a, b) => a.at - b.at || depth(a.t) - depth(b.t));
  const out: string[] = [];
  for (let i = 0; i <= mountArgv.length; i++) {
    for (const x of inserts) if (x.at === i) out.push('--tmpfs', x.t);
    if (i < mountArgv.length) out.push(mountArgv[i]!);
  }
  return out;
}

/**
 * The mounts in an argv from core's bwrapArgs: everything before `--chdir`. Throws unless what follows is exactly
 * `--chdir <cwd> --clearenv (--setenv k v)* -- <node> <ESA forwarder> <port> <socket> -- <command...>` for the
 * given values, so nothing ESA adds after `--chdir` is lost unseen. Exported for its test.
 */
export function esaMounts(argv: string[], want: { cwd: string; command: string[]; node: string; forwarder: string;
  port: number; socket: string }): string[] {
  const i = argv.indexOf('--chdir');
  const bad = (why: string) => new Error(`bwrapArgs gave an unexpected tail (${why}): ${JSON.stringify(argv.slice(Math.max(i, 0)))}`);
  if (i < 0) throw bad('no --chdir');
  if (argv[i + 1] !== want.cwd || argv[i + 2] !== '--clearenv') throw bad('not `--chdir <cwd> --clearenv`');
  let j = i + 3;
  while (argv[j] === '--setenv') {
    if (j + 2 >= argv.length) throw bad('a cut --setenv');
    j += 3;
  }
  const rest = argv.slice(j);
  const expect = ['--', want.node, want.forwarder, String(want.port), want.socket, '--', ...want.command];
  if (rest.length !== expect.length || rest.some((v, k) => v !== expect[k])) throw bad('not `-- <node> <forwarder> <port> <socket> -- <command>`');
  return argv.slice(0, i);
}

/** ESA's mounts for this (validated) spec. Throws (from ESA's maskMounts) on a bind that is a masked path or
 * inside one. */
function mounts(s: LineSpec, extraRo: string[], binds: { src: string; dest: string }[]): string[] {
  const argv = bwrapArgs({
    bwrap: 'bwrap', cwd: s.cwd, env: {}, port: CUT.port, socket: CUT.socket, command: s.command, home: s.home, node: CUT.node,
    roBinds: [...s.ro, ...s.homeBinds.filter((b) => !b.rw).map((b) => b.path), ...extraRo],
    rwBinds: [...s.rw, ...s.homeBinds.filter((b) => b.rw).map((b) => b.path)],
    binds, masked: s.masked,
  });
  return esaMounts(argv, { cwd: s.cwd, command: s.command, forwarder: ESA_FORWARDER, ...CUT });
}

function envArgs(env: Record<string, string>): string[] {
  return Object.entries(env).flatMap(([k, v]) => ['--setenv', k, v]);
}

/** A script run: no network (not even the proxy), the given env only. */
export function scriptLine(spec: LineSpec): string[] {
  const s = validate(spec);
  return [...withTmpfs(mounts(s, [], []), s.tmpfs), '--new-session', '--chdir', s.cwd, '--clearenv', ...envArgs(s.env), '--', ...s.command];
}

/** A run whose only route out is the egress proxy, through the forwarder on 127.0.0.1:<port>. */
export function netLine(spec: NetSpec): string[] {
  for (const k of Object.keys(spec.env)) {
    if (PROXY_VAR.test(k)) throw new Error(`sandbox env must not set ${k}: netLine sets the proxy itself`);
  }
  if (!Number.isInteger(spec.port) || spec.port < 1 || spec.port > 65535) {
    throw new Error(`sandbox forwarder port ${String(spec.port)} is not in 1..65535`);
  }
  absolute('proxy socket', spec.proxySocket);
  // mountOrder drops a missing source silently: the line would have no route and no error.
  if (!fs.existsSync(spec.proxySocket)) throw new Error(`sandbox proxy socket ${spec.proxySocket} does not exist`);
  const s = validate(spec);
  const node = spec.node ?? process.execPath;
  absolute('node', node);
  // HOME is an empty tmpfs: a node under it (nvm) must be bound to run at all.
  const extraRo = [FORWARDER, ...(within(path.resolve(node), path.resolve(s.home)) ? [node] : [])];
  const url = `http://127.0.0.1:${spec.port}`;
  const env = { ...s.env, HTTPS_PROXY: url, https_proxy: url, HTTP_PROXY: url, http_proxy: url };
  return [
    ...withTmpfs(mounts(s, extraRo, [{ src: spec.proxySocket, dest: SANDBOX_PROXY_SOCKET }]), s.tmpfs),
    '--new-session', '--chdir', s.cwd, '--clearenv', ...envArgs(env),
    '--', node, FORWARDER, String(spec.port), SANDBOX_PROXY_SOCKET, '--', ...s.command,
  ];
}

/** netLine's spec plus env vars that must never reach an argv (4a; STEP-2-PLAN §2.8). Keys /^[A-Z_][A-Z0-9_]*$/,
 * none also in env, no proxy variable; values non-empty, no NUL. */
export interface SecretNetSpec extends NetSpec { secrets: Record<string, string> }

const SECRET_KEY = /^[A-Z_][A-Z0-9_]*$/;

/**
 * netLine's argv with `--args <fd>` after `--clearenv` and the plain `--setenv` list, before the forwarder's `--`;
 * payload = `--setenv\0K\0V\0` per secret, for bwrap to read from the inherited pipe at `fd` (DESIGN §11a; SPIKE
 * §14 item 4). No secret value ever appears in argv, nor in any error this throws (keys and the fd only).
 */
export function netLineSecret(s: SecretNetSpec, fd: number): { argv: string[]; payload: Buffer } {
  if (!Number.isInteger(fd) || fd < 3) throw new Error(`sandbox secret fd ${String(fd)} is not an integer >= 3`);
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(s.secrets)) {
    if (!SECRET_KEY.test(k)) throw new Error(`sandbox secret key ${JSON.stringify(k)} is outside /^[A-Z_][A-Z0-9_]*$/`);
    if (PROXY_VAR.test(k)) throw new Error(`sandbox secret key ${k} is a proxy variable: netLine sets the proxy itself`);
    if (Object.hasOwn(s.env, k)) throw new Error(`sandbox secret key ${k} is also in env`);
    if (typeof v !== 'string' || v.length === 0) throw new Error(`sandbox secret ${k} has an empty value`);
    if (v.includes('\0')) throw new Error(`sandbox secret ${k} has a value containing NUL`);
    parts.push(Buffer.from(`--setenv\0${k}\0${v}\0`, 'utf8'));
  }
  const { secrets: _, ...plain } = s;
  const line = netLine(plain);
  // Walk netLine's tail rather than search for `--`: a plain env value may itself be `--`.
  let j = line.indexOf('--clearenv');
  if (j < 0) throw new Error('netLine gave no --clearenv');
  j += 1;
  while (line[j] === '--setenv') j += 3;
  if (line[j] !== '--') throw new Error('netLine gave an unexpected tail after its --setenv list');
  return { argv: [...line.slice(0, j), '--args', String(fd), ...line.slice(j)], payload: Buffer.concat(parts) };
}
