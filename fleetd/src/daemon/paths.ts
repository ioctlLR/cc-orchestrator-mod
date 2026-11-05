// paths: every path fleetd derives from its state dir, config dir and socket (STEP-1-PLAN §1
// "Derived paths", DESIGN §11a, §8). Pure: touches nothing on disk.

import path from 'node:path';

export interface PathArgs {
  stateDir: string;
  configDir: string;
  socket: string;
  /** The bare clones' root (G42); absent, `<state>/projects`. The no-flag default `~/projects` is set by parseArgs. */
  projects?: string;
  /** 7a (G537): pi's managed install (--pi-dir); absent, Paths.piInstall is too. */
  piDir?: string;
}

export interface Paths {
  stateDir: string;
  configDir: string;
  socket: string;
  socketDir: string;
  db: string;
  lock: string;
  esaState: string;
  tasks: string;
  worktrees: string;
  workers: string;
  chats: string;
  parcels: string;
  pkg: string;
  routerKey: string;
  /** The bare clones' root: clone of project <key> at `<projects>/<key>` (G42). */
  projects: string;
  /** fleetd's global git config, GIT_CONFIG_GLOBAL for every git it runs (G43). */
  gitconfig: string;
  /** The egress proxy's runDir (its sockets are <egressRun>/egress/<id>.sock): under the state dir and outside the
   * socket dir and the config dir, which sandboxes mask (a bind inside a mask fails closed). It is also kept apart
   * from <state>/egress, G75's refused-log dir, by that ruling (not a mask). */
  egressRun: string;
  /** pi's managed install, ESA's pi.install_dir (G537); absent, ESA's default stands. */
  piInstall?: string;
}

export function paths(args: PathArgs): Paths {
  const state = path.resolve(args.stateDir);
  const config = path.resolve(args.configDir);
  const socket = path.resolve(args.socket);
  return {
    stateDir: state,
    configDir: config,
    socket,
    socketDir: path.dirname(socket),
    db: path.join(state, 'fleetd.sqlite'),
    lock: path.join(state, 'fleetd.lock'),
    esaState: path.join(state, 'esa'),
    tasks: path.join(state, 'tasks'),
    worktrees: path.join(state, 'worktrees'),
    workers: path.join(state, 'workers'),
    chats: path.join(state, 'chats'),
    parcels: path.join(state, 'parcels'),
    pkg: path.join(state, 'pkg'),
    routerKey: path.join(config, 'router.key'),
    projects: args.projects === undefined ? path.join(state, 'projects') : path.resolve(args.projects),
    gitconfig: path.join(state, 'gitconfig'),
    egressRun: path.join(state, 'proxy'),
    ...(args.piDir === undefined ? {} : { piInstall: path.resolve(args.piDir) }),
  };
}
