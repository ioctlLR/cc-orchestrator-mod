// The fleet's own tools and toolchains for 6b's bootstrap (DESIGN §2b, §4 Bootstrap "Toolchains are the fleet's";
// STEP-2-PLAN §3 9b). 9b's stand-in until config names them (G420): each tool is the first executable of its name in
// toolDirs(home), fleet's home first (G543) (node is fleetd's own), and the versions are asked of the tools themselves, once, the first time the
// toolchain check reads them, so a start runs nothing for a fleet whose projects list no ecosystem.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { bindRefusal, homePlaceRefusal } from '../config/home-places.ts';
import type { FleetToolchains, Tools } from '../runners/bootstrap/eco.ts';
import { within } from '../runners/bootstrap/util.ts';

/** The system dirs the fleet's tools are looked for in, after fleet's home ones (never fleetd's own PATH). */
export const TOOL_DIRS: readonly string[] = ['/usr/local/bin', '/usr/bin', '/bin'];
const VERSION_TIMEOUT_MS = 5000;
/** The tools' version probes run with this env only, never fleetd's. */
const TOOL_ENV: NodeJS.ProcessEnv = { PATH: TOOL_DIRS.join(':') };

function find(name: string, dirs: readonly string[]): string | undefined {
  for (const d of dirs) {
    const f = path.join(d, name);
    try {
      fs.accessSync(f, fs.constants.X_OK);
      if (fs.statSync(f).isFile()) return f;
    } catch { /* not here */ }
  }
  return undefined;
}

/** Where the fleet's tools are looked for, in order: fleet's home first (G543). */
export function toolDirs(home: string): string[] {
  return [path.join(home, '.local', 'bin'), path.join(home, '.cargo', 'bin'), ...TOOL_DIRS];
}

export const JAVA21 = '/usr/lib/jvm/java-21-openjdk-amd64/bin/java';
export const ANDROID_SDK = '/opt/android-sdk';

export function fleetTools(home: string, dirs: readonly string[] = toolDirs(home)): Tools {
  const out: Tools = { node: process.execPath };
  for (const [k, name] of [['npm', 'npm'], ['pnpm', 'pnpm'], ['cargo', 'cargo'], ['uv', 'uv'], ['python', 'python3']] as const) {
    const f = find(name, dirs);
    if (f !== undefined) out[k] = f;
  }
  // D-P10: fixed places, since `java` on PATH is 25 and the SDK is no binary.
  if (fs.existsSync(JAVA21)) out.java = JAVA21;
  if (fs.existsSync(path.join(ANDROID_SDK, 'platforms'))) out.androidSdk = ANDROID_SDK;
  return out;
}

function realOr(p: string): string {
  try { return fs.realpathSync(p); } catch { return p; }
}

/** A tool's read-only binds in fleet's home (G543): each judged by its realpath against home-places.ts, a refused
 * one thrown naming the tool and the place (G564), since a dropped bind would only break the tool later. */
export function toolBinds(home: string, tools: Tools): { path: string; rw: false }[] {
  const homes = [path.resolve(home), realOr(path.resolve(home))];
  const realHome = homes[1]!;
  const out: string[] = [];
  const bind = (tool: string, p: string): void => {
    const why = bindRefusal(realHome, p);
    if (why !== undefined) throw new Error(`${tool}: refusing to bind ${p}: ${why}`);
    if (!out.includes(p)) out.push(p);
  };
  for (const [tool, bin] of Object.entries(tools)) {
    if (bin === undefined) continue;
    const found = path.resolve(bin);   // a lexical .. never reaches a bind
    const dir = path.dirname(found);
    if (!homes.some((h) => within(dir, h))) continue;   // found outside home: nothing to bind
    bind(tool, dir);   // decided by the dir's realpath, so argv[0] exists inside whatever the tool links to
    let real: string;
    try { real = fs.realpathSync(found); } catch { continue; }   // absent: its dir as given
    const rel = path.relative(realHome, real);
    if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue;   // resolves outside home: adds nothing
    const segs = rel.split(path.sep);
    const place = homePlaceRefusal(segs.join('/'));
    if (place !== undefined) throw new Error(`${tool}: refusing ${bin}: it resolves to ${real}, which would expose ${place}`);
    // The package root of a node_modules tool (npm, pnpm), never a guess from a stray package.json.
    const nm = segs.lastIndexOf('node_modules');
    const depth = segs[nm + 1]?.startsWith('@') === true ? 3 : 2;   // node_modules/@scope/name
    if (nm !== -1 && nm + depth < segs.length) bind(tool, path.join(realHome, ...segs.slice(0, nm + depth)));
    const extra = tool === 'uv' ? path.join(realHome, '.local', 'share', 'uv', 'python')
      : tool === 'cargo' ? path.join(realHome, '.rustup') : undefined;
    if (extra !== undefined && fs.existsSync(extra)) bind(tool, extra);
  }
  return out.map((p) => ({ path: p, rw: false }));
}

/** The first dotted version a tool prints for `args`, without a leading `v`. */
function version(bin: string | undefined, args: string[], env: NodeJS.ProcessEnv = TOOL_ENV): string | undefined {
  if (bin === undefined) return undefined;
  const r = spawnSync(bin, args, { encoding: 'utf8', timeout: VERSION_TIMEOUT_MS, env });
  const m = /\bv?(\d+(?:\.\d+)+)\b/.exec(`${r.stdout ?? ''}${r.stderr ?? ''}`);
  return m?.[1];
}

/** Lazy: each field is computed on its first read and kept. rustup and rustc are looked for in `dirs` (G565). */
export function fleetToolchains(tools: Tools, dirs: readonly string[] = TOOL_DIRS): FleetToolchains {
  const env: NodeJS.ProcessEnv = { PATH: dirs.join(':') };
  const memo = new Map<string, unknown>();
  const once = <T>(k: string, f: () => T): T => {
    if (!memo.has(k)) memo.set(k, f());
    return memo.get(k) as T;
  };
  const list = (v: string | undefined): string[] => (v === undefined ? [] : [v]);
  return {
    get node() { return once('node', () => [process.versions.node]); },
    get python() { return once('python', () => list(version(tools.python, ['--version']))); },
    get rust() {
      return once('rust', () => {
        const rustup = find('rustup', dirs);
        if (rustup === undefined) return list(version(find('rustc', dirs), ['--version'], env));
        const r = spawnSync(rustup, ['toolchain', 'list'], { encoding: 'utf8', timeout: VERSION_TIMEOUT_MS, env });
        return (r.stdout ?? '').split('\n').map((l) => l.trim().split(/\s+/)[0]!.split('-')[0]!).filter((n) => n !== '');
      });
    },
    get managers() {
      return once('managers', () => {
        const m: Record<string, string> = {};
        for (const k of ['npm', 'pnpm'] as const) {
          const v = version(tools[k], ['--version']);
          if (v !== undefined) m[k] = v;
        }
        return m;
      });
    },
  };
}
