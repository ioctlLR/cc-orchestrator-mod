// The egress proxy's host allowlist and address screen, pure (STEP-2-PLAN §2.5, §3 "3a", §6 G48;
// DESIGN §4 Bootstrap "Egress", §6 Sandboxes, D-P6). Its rules (entry forms, the authority form,
// check order, keys, the blocked ranges) are pinned in the header of test/egress/allowlist.test.ts.
//
// Security notes:
// - Every input is screened as bytes before anything else: ASCII letters, digits, '.', '-' and one
//   ':' for a name; a length cap first, so hostile input costs a bounded scan. Lowercasing happens
//   only after that screen, so a non-ASCII letter that lowercases to ASCII (U+212A KELVIN SIGN to
//   'k') can never pass for a listed name.
// - A name whose last label is all digits or 0x-hex is an IP literal: getaddrinfo would read
//   "127.1" or "0x7f000001" as an address without asking DNS.
// - A malformed target yields the one key "(malformed)": nothing from it reaches a key or a log.
// - isBlockedAddress fails closed: anything that is not a plain IPv4 or IPv6 address (a zone id
//   included) is blocked.

import net from 'node:net';

export type RefusalReason = 'not-listed' | 'port' | 'ip-literal' | 'blocked-address' | 'not-connect' | 'malformed';

export type Verdict =
  | { ok: true; host: string; port: number; key: string }
  | { ok: false; reason: 'not-listed' | 'port' | 'ip-literal' | 'malformed'; key: string };

export interface Allowlist {
  /** Normalized "host:port", in the order given, deduped. */
  readonly entries: string[];
  /** The CONNECT request-target (authority form), verbatim. */
  check(authority: string): Verdict;
}

/** The shared key of every malformed target. */
export const MALFORMED_KEY = '(malformed)';

/** A classified "host:port": a valid name (normalized) or an IP literal (bracketed when IPv6). */
export interface Authority { kind: 'name' | 'ip'; host: string; port: number; key: string }

const MAX_NAME = 253;
const MAX_LABEL = 63;
/** Longest authority worth looking at: a bracketed full IPv6 with a dotted tail, or a name, plus ":65535". */
const MAX_AUTHORITY = MAX_NAME + 1 + 6;
const LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const NUMERIC_LABEL = /^(?:[0-9]+|0x[0-9a-f]*)$/;
const PORT = /^[1-9][0-9]{0,4}$/;

function parsePort(s: string): number | null {
  if (!PORT.test(s)) return null;
  const n = Number(s);
  return n <= 65535 ? n : null;
}

/** A name screened to [A-Za-z0-9.-]: one trailing dot dropped, lowercased, LDH-checked; null if invalid. */
function normalizeName(raw: string): string | null {
  if (!/^[A-Za-z0-9.-]+$/.test(raw)) return null;
  const name = (raw.endsWith('.') ? raw.slice(0, -1) : raw).toLowerCase();
  if (name.length === 0 || name.length > MAX_NAME) return null;
  for (const label of name.split('.')) {
    if (label.length > MAX_LABEL || !LABEL.test(label)) return null;
  }
  return name;
}

/** True for a normalized name getaddrinfo would read as an IPv4 address (last label numeric). */
function looksNumeric(name: string): boolean {
  return NUMERIC_LABEL.test(name.slice(name.lastIndexOf('.') + 1));
}

/** The text inside "[...]" when it is a plain IPv6 address (no zone id), lowercased; else null. */
function bracketedV6(raw: string): string | null {
  if (!raw.startsWith('[') || !raw.endsWith(']')) return null;
  const inner = raw.slice(1, -1);
  if (!/^[0-9A-Fa-f:.]+$/.test(inner) || !net.isIPv6(inner)) return null;
  return inner.toLowerCase();
}

/**
 * Classify an authority "host:port" (port required) or "[v6]:port". Null when malformed. With
 * `defaultPort`, a missing port takes it (for an absolute URI's authority).
 */
export function parseAuthority(raw: string, defaultPort?: number): Authority | null {
  if (raw.length === 0 || raw.length > MAX_AUTHORITY) return null;
  let hostPart = raw;
  let port: number | null = defaultPort ?? null;
  const close = raw.lastIndexOf(']');
  const colon = raw.lastIndexOf(':');
  if (colon > close) {
    hostPart = raw.slice(0, colon);
    port = parsePort(raw.slice(colon + 1));
  }
  if (port === null) return null;
  if (hostPart.startsWith('[')) {
    const v6 = bracketedV6(hostPart);
    if (v6 === null) return null;
    const host = `[${v6}]`;
    return { kind: 'ip', host, port, key: `${host}:${port}` };
  }
  const name = normalizeName(hostPart);
  if (name === null) return null;
  return { kind: looksNumeric(name) ? 'ip' : 'name', host: name, port, key: `${name}:${port}` };
}

/** Parse the allow entries ("host" for port 443, or "host:port"); throws an Error naming a bad entry. */
export function parseAllow(entries: string[]): Allowlist {
  const ports = new Map<string, Set<number>>();
  const out: string[] = [];
  for (const entry of entries) {
    const bad = (why: string): Error => new Error(`egress allow entry ${JSON.stringify(entry)}: ${why}`);
    if (typeof entry !== 'string') throw bad('not a string');
    // An entry is a name with an optional port: never brackets, so IPv6 and anything else fails here.
    const m = /^([A-Za-z0-9.-]+)(?::([^:]*))?$/.exec(entry);
    if (!m) throw bad('not a host or host:port (no scheme, path, userinfo, wildcard or IP literal)');
    const port = m[2] === undefined ? 443 : parsePort(m[2]);
    if (port === null) throw bad('the port must be decimal 1-65535 with no sign or leading zero');
    const name = normalizeName(m[1]!);
    if (name === null) throw bad('not a valid host name (LDH labels of 1-63 chars, at most 253 chars)');
    if (looksNumeric(name)) throw bad('an IP literal; list a host name');
    const key = `${name}:${port}`;
    let set = ports.get(name);
    if (!set) ports.set(name, (set = new Set()));
    if (set.has(port)) continue;
    set.add(port);
    out.push(key);
  }
  return {
    entries: out,
    check(authority: string): Verdict {
      const a = typeof authority === 'string' ? parseAuthority(authority) : null;
      if (a === null) return { ok: false, reason: 'malformed', key: MALFORMED_KEY };
      if (a.kind === 'ip') return { ok: false, reason: 'ip-literal', key: a.key };
      const listed = ports.get(a.host);
      if (!listed) return { ok: false, reason: 'not-listed', key: a.key };
      if (!listed.has(a.port)) return { ok: false, reason: 'port', key: a.key };
      return { ok: true, host: a.host, port: a.port, key: a.key };
    },
  };
}

// ---- the address screen -------------------------------------------------------------------------

/** Dotted-quad IPv4 to a 32-bit unsigned number; the text must already pass net.isIPv4. */
function v4Number(s: string): number {
  return s.split('.').reduce((acc, o) => acc * 256 + Number(o), 0);
}

function v4Blocked(a: number): boolean {
  const in4 = (base: string, bits: number): boolean => {
    const size = 2 ** (32 - bits);
    return Math.floor(a / size) === Math.floor(v4Number(base) / size);
  };
  return in4('0.0.0.0', 8) || in4('10.0.0.0', 8) || in4('100.64.0.0', 10) || in4('127.0.0.0', 8)
    || in4('169.254.0.0', 16) || in4('172.16.0.0', 12) || in4('192.0.0.0', 24) || in4('192.168.0.0', 16)
    || in4('198.18.0.0', 15) || in4('224.0.0.0', 4) || in4('240.0.0.0', 4);
}

/** IPv6 text (already passing net.isIPv6, no zone id) to its eight 16-bit groups. */
function v6Groups(s: string): number[] {
  let text = s;
  const tail: number[] = [];
  const lastColon = text.lastIndexOf(':');
  if (text.includes('.', lastColon)) {
    const v4 = v4Number(text.slice(lastColon + 1));
    tail.push(Math.floor(v4 / 65536), v4 % 65536);
    text = text.slice(0, lastColon + 1);
    // "::1.2.3.4" leaves "::", "a::1.2.3.4" leaves "a::", "a:b:c:d:e:f:1.2.3.4" leaves "a:...:f:".
    if (text.endsWith(':') && !text.endsWith('::')) text = text.slice(0, -1);
  }
  const groups = (part: string): number[] => (part === '' ? [] : part.split(':').map((g) => parseInt(g, 16)));
  const dbl = text.indexOf('::');
  let head: number[];
  if (dbl < 0) {
    head = groups(text);
  } else {
    const left = groups(text.slice(0, dbl));
    const right = groups(text.slice(dbl + 2));
    const fill = 8 - tail.length - left.length - right.length;
    head = [...left, ...new Array<number>(fill).fill(0), ...right];
  }
  return [...head, ...tail];
}

/** True for a resolver answer fleetd must not dial (see the header of allowlist.test.ts). */
export function isBlockedAddress(address: string): boolean {
  if (typeof address !== 'string') return true;
  if (net.isIPv4(address)) return v4Blocked(v4Number(address));
  if (!/^[0-9A-Fa-f:.]+$/.test(address) || !net.isIPv6(address)) return true;
  const g = v6Groups(address);
  if (g.length !== 8) return true;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [number, number, number, number, number, number, number, number];
  const zero4 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  if (zero4 && g5 === 0) return true; // ::/96: unspecified, loopback, IPv4-compatible
  if (zero4 && g5 === 0xffff) return v4Blocked(g6 * 65536 + g7); // ::ffff:0:0/96, by the embedded IPv4
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true; // 64:ff9b::/96
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 1) return true; // 64:ff9b:1::/48
  if (g0 === 0x2002) return true; // 6to4
  if (g0 === 0x2001 && g1 === 0) return true; // Teredo 2001::/32: tunnels to an embedded IPv4
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true; // link-local, site-local
  if ((g0 & 0xfe00) === 0xfc00) return true; // unique local
  if ((g0 & 0xff00) === 0xff00) return true; // multicast
  return false;
}
