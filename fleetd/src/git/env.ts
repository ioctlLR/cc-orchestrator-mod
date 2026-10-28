// env: the environment fleetd's git runs under (STEP-2-PLAN §2.3, §3 2a; G43 as amended by G98).
//
// Built from nothing, never inherited: only PATH comes from fleetd's process. HOME and XDG_CONFIG_HOME
// are fleetd's own (`<state>/git-home`), so the process HOME's ~/.netrc, ~/.config/git/ignore and
// ~/.config/git/attributes never apply; system config is off and the global config is
// `<state>/gitconfig`; no askpass reaches git and it never prompts. GIT_DIR and GIT_WORK_TREE come from
// the GitEnv, so a worktree's `.git` file is never read. The owner's side (`fleet project add`, on its
// own checkout) has ownerBaseGitEnv instead; the owner's git never runs in a `fleet` directory (DESIGN
// §2b "Git through fleetd").

import fs from 'node:fs';
import path from 'node:path';
import type { Paths } from '../daemon/paths.ts';
import type { GitEnv } from './run.ts';

/** What `<state>/gitconfig` holds: fleetd's identity and no hooks. */
const GITCONFIG = '[user]\n\tname = fleetd\n\temail = fleetd@localhost\n[core]\n\thooksPath = /dev/null\n';

/** fleetd's own HOME for git: an empty dir under the state dir. */
export function gitHome(p: Paths): string {
  return path.join(p.stateDir, 'git-home');
}

/** Writes `<state>/gitconfig` (and fleetd's empty git HOME) when missing or different; idempotent. Run by fleetd only. */
export function ensureGitconfig(p: Paths): void {
  fs.mkdirSync(p.stateDir, { recursive: true });
  fs.mkdirSync(gitHome(p), { recursive: true, mode: 0o700 });
  let current: string | undefined;
  try {
    current = fs.readFileSync(p.gitconfig, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (current === GITCONFIG) return;
  const tmp = `${p.gitconfig}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  fs.writeFileSync(tmp, GITCONFIG, { mode: 0o644, flag: 'wx' });
  fs.renameSync(tmp, p.gitconfig);
}

/** The base environment (no GIT_DIR): what every git fleetd runs gets. */
export function baseGitEnv(p: Paths): Record<string, string> {
  const home = gitHome(p);
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    LC_ALL: 'C',
    LANG: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: p.gitconfig,
    GIT_TERMINAL_PROMPT: '0',
  };
}

/**
 * The base environment for git run as the owner on its own checkout (`fleet project add`): like
 * baseGitEnv but with no global config at all and a HOME that does not exist, so neither the owner's
 * global config nor anything of fleet's steers it.
 */
export function ownerBaseGitEnv(): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: '/nonexistent/fleet-project-add',
    XDG_CONFIG_HOME: '/nonexistent/fleet-project-add/.config',
    LC_ALL: 'C',
    LANG: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
  };
}

/** The only way fleetd builds a GitEnv for its own (the `fleet` user's) git. */
export function gitEnv(p: Paths, o: { gitDir: string; workTree?: string }): GitEnv {
  const gitDir = path.resolve(o.gitDir);
  const workTree = o.workTree === undefined ? undefined : path.resolve(o.workTree);
  const env: Record<string, string> = { ...baseGitEnv(p), GIT_DIR: gitDir };
  if (workTree !== undefined) env.GIT_WORK_TREE = workTree;
  return workTree === undefined ? { gitDir, env } : { gitDir, workTree, env };
}
