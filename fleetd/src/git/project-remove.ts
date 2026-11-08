// project-remove: fleetd's side of `fleet project remove` (STEP-5-PLAN owner todos, owner 2026-11-06 00:46; archive
// by default, ruled 2026-11-08). The inverse of project-create, run by fleetd as itself for the `project_remove` call.
//
// - Refused (409) while any open pipeline belongs to the project; 404 for a project that is not configured.
// - Archive (default): the bare clone and the config files (`<key>.json`, `<key>.merge.json` when present) move to
//   `<state>/archive/<key>/<stamp>/` (clone/, project.json, merge.json), 0700. Purge: they are deleted instead.
// - Either way the package caches (`<pkg>/<key>`) and any leftover worktree dir (`<worktrees>/<key>`) are deleted:
//   both are rebuilt on demand. A Gradle cache's `ro/` is read-only by design, so the tree is made writable first.
// - Synchronous from the check to the last move, so no call of fleetd's one process lands in between. The config
//   watcher drops the project once its file is gone. The owner's checkout is never touched (the CLI removes its
//   `fleet` remote).

import fs from 'node:fs';
import path from 'node:path';
import type { FleetConfig } from '../config/types.ts';
import type { Paths } from '../daemon/paths.ts';
import type { ProjectKey } from '../domain.ts';
import { CallError } from '../socket/protocol.ts';
import type { Store } from '../store/store.ts';
import { realPathProblem } from './clone-path.ts';

export interface ProjectRemoveReq { key: string; purge?: boolean }
/** `checkout`: the owner's checkout the project named, so the CLI can drop its `fleet` remote. */
export interface ProjectRemoveRes { key: ProjectKey; archived: string | null; checkout: string | null }
export interface ProjectRemoveDeps { paths: Paths; configDir: string; config: () => FleetConfig; store: Store; now: () => number }

/** Deletes a tree, making every dir in it writable first (a Gradle `ro/` cache is read-only). */
function rmTree(dir: string): void {
  if (!fs.existsSync(dir)) return;
  const walk = (d: string): void => {
    fs.chmodSync(d, 0o700);
    for (const e of fs.readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) walk(path.join(d, e.name));
  };
  if (fs.lstatSync(dir).isDirectory()) walk(dir);
  fs.rmSync(dir, { recursive: true, force: true });
}

/** A rename, or a copy and delete across filesystems (fleet's state and config dirs may be on different ones). */
function move(from: string, to: string): void {
  try {
    fs.renameSync(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    fs.cpSync(from, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
    rmTree(from);
  }
}

export function projectRemove(req: ProjectRemoveReq, deps: ProjectRemoveDeps): ProjectRemoveRes {
  const key = req.key as ProjectKey;
  const project = deps.config().projects.get(key);
  if (project === undefined) throw new CallError('not_found', `no project ${req.key} is configured`);
  const parts = key.split('/');
  const live = deps.store.pipelines.open().filter((p) => deps.store.tasks.get(p.root)?.project === key).map((p) => p.root);
  if (live.length > 0) throw new CallError('conflict', `project ${key} has open pipelines (${live.join(', ')}); cancel them or let them close first`);
  const moved = realPathProblem(deps.paths.projects, parts)
    ?? realPathProblem(path.join(deps.configDir, 'projects'), [...parts.slice(0, -1), `${parts.at(-1)}.json`]);
  if (moved !== undefined) throw new CallError('conflict', `project ${key}: ${moved}; left as it was`);

  const clone = path.join(deps.paths.projects, ...parts);
  const file = path.join(deps.configDir, 'projects', `${key}.json`);
  const merge = path.join(deps.configDir, 'projects', `${key}.merge.json`);
  let archived: string | null = null;
  if (req.purge === true) {
    rmTree(clone);
    fs.rmSync(merge, { force: true });
    fs.rmSync(file, { force: true });
  } else {
    archived = path.join(deps.paths.stateDir, 'archive', ...parts, new Date(deps.now()).toISOString().replace(/[:.]/g, '-'));
    fs.mkdirSync(archived, { recursive: true, mode: 0o700 });
    if (fs.existsSync(clone)) move(clone, path.join(archived, 'clone'));
    if (fs.existsSync(merge)) move(merge, path.join(archived, 'merge.json'));
    move(file, path.join(archived, 'project.json'));   // last: the project stays configured until everything else moved
  }
  rmTree(path.join(deps.paths.pkg, ...parts));
  rmTree(path.join(deps.paths.worktrees, ...parts));
  return { key, archived, checkout: project.checkout ?? null };
}
