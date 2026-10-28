// Helpers shared by 6b's drivers: the packages a build runs, report names, JSON and a small TOML reader
// (fleetd has no TOML dependency; uv.lock and Cargo.lock are machine-written, pyproject.toml and uv.toml are
// read only for the keys the policy names).

import fs from 'node:fs';
import path from 'node:path';
import type { EcoCtx } from './eco.ts';

export function within(p: string, root: string): boolean {
  return p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/** The offline build's packages (listed or approved, sorted, not network exceptions) and the exceptions. */
export function builtPackages(c: EcoCtx): { offline: string[]; exceptions: { package: string; hosts: string[] }[] } {
  const ex = new Set(c.merge.network_exceptions.map((e) => e.package));
  const offline = [...new Set([...c.merge.build_scripts, ...(c.approved ?? [])])].filter((p) => !ex.has(p)).sort();
  return { offline, exceptions: c.merge.network_exceptions };
}

/** A step name for one package: a plain file-name stem (no `/`). */
export function reportName(prefix: string, pkg: string): string {
  return `${prefix}-${pkg.replace(/\//g, '+')}`;
}

/** The most fleetd reads of one repo file (a lockfile is a few MiB). */
export const READ_CAP_BYTES = 32 * 1024 * 1024;

/**
 * The one reader for a file in a worktree (or a cache the fetch wrote): never blocks and never follows a
 * link. Opened O_NOFOLLOW|O_NONBLOCK and fstat'ed: anything but a regular file (a FIFO, a device, a symlink
 * to /dev/zero, a directory) throws, as does a symlinked parent dir or a file over `cap`. Missing: undefined.
 */
export function readRepoBytes(file: string, cap = READ_CAP_BYTES): Buffer | undefined {
  const abs = path.resolve(file);
  let fd: number;
  try {
    fd = fs.openSync(abs, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    if (code === 'ELOOP') throw new Error(`${abs} is a symlink; fleetd reads no linked repo file`);
    throw error;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error(`${abs} is not a regular file`);
    if (st.size > cap) throw new Error(`${abs} is ${st.size} bytes, over fleetd's ${cap}-byte cap`);
    let dir: string;
    try {
      dir = fs.realpathSync(path.dirname(abs));
    } catch {
      dir = '';
    }
    if (dir !== path.dirname(abs)) throw new Error(`${abs} is under a symlinked dir`);
    const buf = Buffer.alloc(Math.min(st.size, cap) + 1);
    let n = 0;
    for (;;) {
      const r = fs.readSync(fd, buf, n, buf.length - n, null);
      if (r === 0) break;
      n += r;
      if (n > cap) throw new Error(`${abs} grew past fleetd's ${cap}-byte cap`);
      if (n === buf.length) break;
    }
    return buf.subarray(0, n);
  } finally {
    fs.closeSync(fd);
  }
}

export function readText(file: string, cap = READ_CAP_BYTES): string | undefined {
  return readRepoBytes(file, cap)?.toString('utf8');
}

export function readJson(file: string): unknown {
  const t = readText(file);
  return t === undefined ? undefined : JSON.parse(t);
}

export function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// ---- TOML (the subset these files use: tables, array tables, dotted keys, strings, numbers, booleans,
// dates as strings, arrays and inline tables; multi-line strings) ----

export type Toml = Record<string, unknown>;

export function readToml(file: string): Toml | undefined {
  const t = readText(file);
  return t === undefined ? undefined : parseToml(t);
}

/** Keys that would reach Object.prototype through a plain object; refused outright. */
const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
/** The deepest nesting of arrays and inline tables read, and the longest input. */
export const TOML_MAX_DEPTH = 64;
export const TOML_MAX_BYTES = READ_CAP_BYTES;

/** A table with no prototype, so no key reaches Object.prototype. */
const table0 = (): Toml => Object.create(null) as Toml;

export function parseToml(src: string): Toml {
  if (src.length > TOML_MAX_BYTES) throw new Error(`TOML: the input is over ${TOML_MAX_BYTES} bytes`);
  const root: Toml = table0();
  let depth = 0;
  let cur: Toml = root;
  let i = 0;
  const fail = (why: string): never => {
    const line = src.slice(0, i).split('\n').length;
    throw new Error(`TOML: ${why} at line ${line}`);
  };
  const ws = () => { while (i < src.length && (src[i] === ' ' || src[i] === '\t')) i++; };
  const comment = () => { if (src[i] === '#') while (i < src.length && src[i] !== '\n') i++; };
  /** Whitespace, newlines and comments (inside arrays). */
  const blank = () => {
    for (;;) {
      ws();
      comment();
      if (src[i] === '\n' || src[i] === '\r') { i++; continue; }
      return;
    }
  };
  const eol = () => {
    ws();
    comment();
    if (src[i] === '\r') i++;
    if (i < src.length && src[i] !== '\n') fail(`unexpected ${JSON.stringify(src[i])}`);
    i++;
  };
  const basic = (): string => {
    if (src.startsWith('"""', i)) {
      i += 3;
      if (src[i] === '\n') i++;
      const end = src.indexOf('"""', i);
      if (end < 0) fail('unterminated string');
      const s = src.slice(i, end);
      i = end + 3;
      return unescape(s);
    }
    i++;
    let s = '';
    while (i < src.length && src[i] !== '"') {
      if (src[i] === '\n') fail('newline in a string');
      if (src[i] === '\\') { s += src.slice(i, i + 2); i += 2; continue; }
      s += src[i++];
    }
    if (src[i] !== '"') fail('unterminated string');
    i++;
    return unescape(s);
  };
  const literal = (): string => {
    if (src.startsWith("'''", i)) {
      i += 3;
      if (src[i] === '\n') i++;
      const end = src.indexOf("'''", i);
      if (end < 0) fail('unterminated string');
      const s = src.slice(i, end);
      i = end + 3;
      return s;
    }
    i++;
    const end = src.indexOf("'", i);
    if (end < 0 || src.slice(i, end).includes('\n')) fail('unterminated string');
    const s = src.slice(i, end);
    i = end + 1;
    return s;
  };
  const key = (): string[] => {
    const parts: string[] = [];
    for (;;) {
      ws();
      if (src[i] === '"') parts.push(basic());
      else if (src[i] === "'") parts.push(literal());
      else {
        const m = sticky(/[A-Za-z0-9_-]+/y, src, i);
        if (m === null) fail('expected a key');
        parts.push(m![0]);
        i += m![0].length;
      }
      if (BAD_KEYS.has(parts.at(-1)!)) fail(`the key ${parts.at(-1)} is refused`);
      ws();
      if (src[i] !== '.') return parts;
      i++;
    }
  };
  const value = (): unknown => {
    ws();
    const ch = src[i];
    if ((ch === '[' || ch === '{') && depth >= TOML_MAX_DEPTH) fail(`nesting deeper than ${TOML_MAX_DEPTH}`);
    if (ch === '"') return basic();
    if (ch === "'") return literal();
    if (ch === '[') {
      i++;
      depth++;
      const arr: unknown[] = [];
      for (;;) {
        blank();
        if (src[i] === ']') { i++; depth--; return arr; }
        arr.push(value());
        blank();
        if (src[i] === ',') { i++; continue; }
        if (src[i] === ']') { i++; depth--; return arr; }
        fail('expected , or ] in an array');
      }
    }
    if (ch === '{') {
      i++;
      depth++;
      const t: Toml = table0();
      ws();
      if (src[i] === '}') { i++; depth--; return t; }
      for (;;) {
        const k = key();
        if (src[i] !== '=') fail('expected = in an inline table');
        i++;
        set(t, k, value());
        ws();
        if (src[i] === ',') { i++; continue; }
        if (src[i] === '}') { i++; depth--; return t; }
        fail('expected , or } in an inline table');
      }
    }
    const m = sticky(/[^,\]}\s#]+(?: [0-9][^,\]}\s#]*)?/y, src, i);
    if (m === null) fail('expected a value');
    const tok = m![0];
    i += tok.length;
    if (tok === 'true') return true;
    if (tok === 'false') return false;
    if (/^[+-]?(\d[\d_]*)$/.test(tok)) return Number(tok.replace(/_/g, ''));
    if (/^[+-]?\d[\d_]*(\.\d[\d_]*)?([eE][+-]?\d+)?$/.test(tok)) return Number(tok.replace(/_/g, ''));
    return tok; // a date, time or other bare token, as written
  };
  const set = (t: Toml, k: string[], v: unknown) => {
    let o = t;
    for (const p of k.slice(0, -1)) {
      if (!isObject(o[p])) o[p] = table0();
      o = o[p] as Toml;
    }
    o[k.at(-1)!] = v;
  };
  const table = (k: string[], array: boolean): Toml => {
    let o: Toml = root;
    k.forEach((p, n) => {
      const last = n === k.length - 1;
      if (last && array) {
        if (!Array.isArray(o[p])) o[p] = [];
        const t: Toml = table0();
        (o[p] as unknown[]).push(t);
        o = t;
        return;
      }
      let next = o[p];
      if (Array.isArray(next)) next = next.at(-1);
      if (!isObject(next)) { next = table0(); o[p] = next; }
      o = next as Toml;
    });
    return o;
  };
  while (i < src.length) {
    blank();
    if (i >= src.length) break;
    if (src[i] === '[') {
      const array = src[i + 1] === '[';
      i += array ? 2 : 1;
      const k = key();
      if (!src.startsWith(array ? ']]' : ']', i)) fail('unterminated table header');
      i += array ? 2 : 1;
      cur = table(k, array);
      eol();
      continue;
    }
    const k = key();
    if (src[i] !== '=') fail('expected =');
    i++;
    set(cur, k, value());
    eol();
  }
  return root;
}

/** A sticky match at `at` (no slice of the rest: a long input stays linear). */
function sticky(re: RegExp, src: string, at: number): RegExpExecArray | null {
  re.lastIndex = at;
  return re.exec(src);
}

function unescape(s: string): string {
  return s.replace(/\\(u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|.)/gs, (_m, e: string) => {
    if (e[0] === 'u' || e[0] === 'U') return String.fromCodePoint(parseInt(e.slice(1), 16));
    return ({ n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', '"': '"', '\\': '\\', '\n': '' } as Record<string, string>)[e] ?? e;
  });
}

/** `t.a.b` when each step is a table. */
export function dig(t: unknown, ...k: string[]): unknown {
  let o = t;
  for (const p of k) {
    if (!isObject(o)) return undefined;
    o = o[p];
  }
  return o;
}

export function strings(v: unknown): string[] {
  if (typeof v === 'string') return [v];
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string');
  return [];
}
