// toolchain: the fleet's toolchains against what a repo asks for (STEP-2-PLAN §3 6b; DESIGN §4 Bootstrap
// "Toolchains are the fleet's (§2b), never fetched on a repo's word"). The rules are pinned in
// test/runners/bootstrap/toolchain.test.ts. Only the files of the listed ecosystems are read; a tool is
// checked by its presence in Tools only (fleetd's config names it; nothing here stats it).

import path from 'node:path';
import type { EcoName, Ecosystem, FleetToolchains, Tools } from './eco.ts';
import { readText } from './util.ts';

export interface ToolchainRefusal { file: string; wants: string; why: string }

const VERSION = /^v?(\d+(?:\.\d+)*)$/;

/** A version matches when its dotted components are a prefix of one the fleet has; a name only by itself. */
function matches(want: string, have: readonly string[]): boolean {
  const m = VERSION.exec(want);
  if (m === null) return have.includes(want);
  const parts = m[1]!.split('.');
  return have.some((h) => {
    const hm = VERSION.exec(h);
    if (hm === null) return false;
    const hp = hm[1]!.split('.');
    return parts.length <= hp.length && parts.every((p, i) => Number(p) === Number(hp[i]));
  });
}

/** The file through the guarded reader; one fleetd cannot read safely (a FIFO, a link) is a refusal. */
function read(worktree: string, file: string, out: ToolchainRefusal[]): string | undefined {
  try {
    return readText(path.join(worktree, file));
  } catch (error) {
    out.push({ file, wants: 'a readable regular file', why: (error as Error).message });
    return undefined;
  }
}

/** Non-empty lines with `#` comments removed. */
function lines(body: string): string[] {
  return body.split('\n').map((l) => l.replace(/#.*$/, '').trim()).filter(Boolean);
}

/** `channel = "..."` in a [toolchain] table (or at the top, for the legacy file's TOML form). */
function rustChannel(body: string): string | undefined {
  let section = '';
  for (const raw of body.split('\n')) {
    const l = raw.replace(/#.*$/, '').trim();
    const h = /^\[([^\]]+)\]$/.exec(l);
    if (h) { section = h[1]!.trim(); continue; }
    const m = /^channel\s*=\s*["']([^"']*)["']$/.exec(l);
    if (m && (section === 'toolchain' || section === '')) return m[1];
  }
  return undefined;
}

const NODE: ReadonlySet<EcoName> = new Set(['npm', 'pnpm']);
const PYTHON: ReadonlySet<EcoName> = new Set(['uv', 'pip']);

export function checkToolchains(o: {
  worktree: string; ecosystems: Pick<Ecosystem, 'name' | 'tools'>[]; tools: Tools; fleet: FleetToolchains;
}): ToolchainRefusal[] {
  const out: ToolchainRefusal[] = [];
  const missing = new Set<string>();
  for (const e of o.ecosystems) {
    for (const t of e.tools) {
      if (o.tools[t] === undefined && !missing.has(t)) {
        missing.add(t);
        out.push({ file: 'merge.json', wants: t, why: `the ${e.name} ecosystem needs the fleet's ${t}, and the fleet has none` });
      }
    }
  }
  const names = new Set(o.ecosystems.map((e) => e.name));
  const any = (set: ReadonlySet<EcoName>) => [...names].some((n) => set.has(n));

  if (any(NODE)) {
    const nvmrc = read(o.worktree, '.nvmrc', out);
    if (nvmrc !== undefined) {
      const want = lines(nvmrc)[0];
      if (want !== undefined && !matches(want, o.fleet.node)) {
        out.push({ file: '.nvmrc', wants: `node ${want}`, why: `the fleet has node ${o.fleet.node.join(', ') || 'none'}` });
      }
    }
    const pkg = read(o.worktree, 'package.json', out);
    if (pkg !== undefined) {
      let pm: unknown;
      try {
        pm = (JSON.parse(pkg) as { packageManager?: unknown }).packageManager;
      } catch {
        pm = undefined; // npm itself reports a broken package.json
      }
      if (pm !== undefined) {
        const m = typeof pm === 'string' ? /^(@?[^@]+)@([^+]+)(?:\+.*)?$/.exec(pm.trim()) : null;
        const have = m ? o.fleet.managers[m[1]!] : undefined;
        const major = (v: string) => /^v?(\d+)/.exec(v)?.[1];
        if (m === null) {
          out.push({ file: 'package.json', wants: `packageManager ${String(pm)}`, why: 'packageManager names no version' });
        } else if (have === undefined) {
          out.push({ file: 'package.json', wants: `packageManager ${String(pm)}`, why: `the fleet has no ${m[1]}` });
        } else if (major(m[2]!) === undefined || major(m[2]!) !== major(have)) {
          out.push({ file: 'package.json', wants: `packageManager ${String(pm)}`, why: `the fleet's ${m[1]} is ${have}, another major version` });
        }
      }
    }
  }

  if (any(PYTHON)) {
    const pv = read(o.worktree, '.python-version', out);
    if (pv !== undefined) {
      const bad = lines(pv).filter((l) => !matches(l, o.fleet.python));
      if (bad.length > 0) out.push({ file: '.python-version', wants: `python ${bad.join(', ')}`, why: `the fleet has python ${o.fleet.python.join(', ') || 'none'}` });
    }
  }

  if (names.has('cargo')) {
    for (const file of ['rust-toolchain.toml', 'rust-toolchain']) {
      const body = read(o.worktree, file, out);
      if (body === undefined) continue;
      const bare = lines(body);
      const want = rustChannel(body) ?? (bare.length === 1 && !bare[0]!.includes('=') && !bare[0]!.startsWith('[') ? bare[0] : undefined);
      if (want === undefined) {
        out.push({ file, wants: 'a rust toolchain fleetd cannot read', why: 'no channel found' });
      } else if (!matches(want, o.fleet.rust)) {
        out.push({ file, wants: `rust ${want}`, why: `the fleet has rust ${o.fleet.rust.join(', ') || 'none'}` });
      }
    } // both are checked: rustup prefers the legacy file when both exist
  }
  return out;
}
