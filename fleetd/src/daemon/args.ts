// args: fleetd's command line (STEP-1-PLAN §1 "Daemon entry", G2, G9; DESIGN §8).
// Pure: `env.home` is the running user's home (for `fleet project add`, the `fleet` user's, G77);
// process.env is never read here. User-supplied
// paths are taken as given (the shell expands `~`).

import path from 'node:path';

export interface Args {
  stateDir: string;
  configDir: string;
  socket: string;
  /** The bare clones' root (G42): `~/projects`, or `<state-dir>/projects` with --state-dir. */
  projects: string;
  dev: boolean;
  /** 4k (G442): `--claude-bin`, default `<home>/.local/bin/claude` (wire.ts takes its realpath). parseArgs always
   * sets it; optional so an Args built by hand (tests) may leave it out, and wire.ts then takes the default. */
  claudeBin?: string;
  /** 4k (G442): `--mod-dir`, default the repo's `mod/` resolved from fleetd's own path (MOD_DIR). */
  modDir?: string;
  /** 7a (G537): `--pi-dir`, pi's managed install (ESA's pi.install_dir); absent, ESA's default stands. */
  piDir?: string;
}

export interface ArgsError {
  error: string;
  usage: string;
}

export const USAGE = [
  'usage: fleetd [--state-dir <dir>] [--config-dir <dir>] [--socket <path>] [--dev] [--claude-bin <path>] [--mod-dir <dir>] [--pi-dir <dir>]',
  '  --state-dir <dir>   state (db, daemon lock, ESA state, ...); default ~/.cache/fleet',
  '                      (the bare clones are ~/projects, or <state-dir>/projects with --state-dir)',
  '  --config-dir <dir>  config; default ~/.config/fleet',
  '  --socket <path>     socket; default ~/run/fleetd.sock, or <state-dir>/run/fleetd.sock with --state-dir',
  '  --dev               dev fleetd running as the owner (G9)',
  '  --claude-bin <path> the claude binary for Anthropic agents; default ~/.local/bin/claude (G442)',
  '  --mod-dir <dir>     the fleet mod loaded into Anthropic agents; default the repo\'s mod/',
  '  --pi-dir <dir>      pi\'s managed install (ESA pi.install_dir); default ESA\'s (G537)',
].join('\n');

/** The repo's mod/, from fleetd's own path (never the cwd): --mod-dir's default. */
export const MOD_DIR = path.resolve(import.meta.dirname, '..', '..', '..', 'mod');

const VALUE_FLAGS = ['--state-dir', '--config-dir', '--socket', '--claude-bin', '--mod-dir', '--pi-dir'] as const;
type ValueFlag = typeof VALUE_FLAGS[number];

function isValueFlag(s: string): s is ValueFlag {
  return (VALUE_FLAGS as readonly string[]).includes(s);
}

export function parseArgs(argv: readonly string[], env: { home: string }): Args | ArgsError {
  const values: Partial<Record<ValueFlag, string>> = {};
  let dev = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === '--dev') {
      dev = true;
    } else if (isValueFlag(a)) {
      const v = argv[i + 1];
      if (v === undefined || v === '') return { error: `${a} needs a value`, usage: USAGE };
      values[a] = v;
      i++;
    } else if (a.startsWith('-')) {
      return { error: `unknown flag ${a}`, usage: USAGE };
    } else {
      return { error: `unexpected argument ${a}`, usage: USAGE };
    }
  }
  const stateGiven = values['--state-dir'];
  const stateDir = stateGiven ?? path.join(env.home, '.cache', 'fleet');
  const configDir = values['--config-dir'] ?? path.join(env.home, '.config', 'fleet');
  const socket = values['--socket']
    ?? (stateGiven !== undefined ? path.join(stateGiven, 'run', 'fleetd.sock') : path.join(env.home, 'run', 'fleetd.sock'));
  const projects = stateGiven !== undefined ? path.join(stateGiven, 'projects') : path.join(env.home, 'projects');
  const claudeBin = values['--claude-bin'] ?? path.join(env.home, '.local', 'bin', 'claude');
  const modDir = values['--mod-dir'] ?? MOD_DIR;
  const piDir = values['--pi-dir'];
  return { stateDir, configDir, socket, projects, dev, claudeBin, modDir, ...(piDir === undefined ? {} : { piDir }) };
}
