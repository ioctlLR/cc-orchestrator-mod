// The fleet's own tools and toolchains for 6b's bootstrap (DESIGN §2b, §4 Bootstrap "Toolchains are the fleet's";
// STEP-2-PLAN §3 9b). 9b's stand-in until config names them (G420): each tool is the first executable of its name in
// TOOL_DIRS (node is fleetd's own), and the versions are asked of the tools themselves, once, the first time the
// toolchain check reads them, so a start runs nothing for a fleet whose projects list no ecosystem.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { FleetToolchains, Tools } from '../runners/bootstrap/eco.ts';

/** Where the fleet's tools are looked for, in order (never fleetd's own PATH). */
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

export function fleetTools(dirs: readonly string[] = TOOL_DIRS): Tools {
  const out: Tools = { node: process.execPath };
  for (const [k, name] of [['npm', 'npm'], ['pnpm', 'pnpm'], ['cargo', 'cargo'], ['uv', 'uv'], ['python', 'python3']] as const) {
    const f = find(name, dirs);
    if (f !== undefined) out[k] = f;
  }
  return out;
}

/** The first dotted version a tool prints for `args`, without a leading `v`. */
function version(bin: string | undefined, args: string[]): string | undefined {
  if (bin === undefined) return undefined;
  const r = spawnSync(bin, args, { encoding: 'utf8', timeout: VERSION_TIMEOUT_MS, env: TOOL_ENV });
  const m = /\bv?(\d+(?:\.\d+)+)\b/.exec(`${r.stdout ?? ''}${r.stderr ?? ''}`);
  return m?.[1];
}

/** Lazy: each field is computed on its first read and kept. */
export function fleetToolchains(tools: Tools): FleetToolchains {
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
        const rustup = find('rustup', TOOL_DIRS);
        if (rustup === undefined) return list(version(find('rustc', TOOL_DIRS), ['--version']));
        const r = spawnSync(rustup, ['toolchain', 'list'], { encoding: 'utf8', timeout: VERSION_TIMEOUT_MS, env: TOOL_ENV });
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
