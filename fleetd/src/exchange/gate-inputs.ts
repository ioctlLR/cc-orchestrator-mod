// gate-inputs: what a gate judge is given beyond its declared inputs (STEP-3-PLAN §3 3g; G479, G481, G570–G573). The
// rules are pinned in the header of test/exchange/gate-inputs.test.ts (GI1–GI7); in short:
//
// - Only a gate (a `check` node with `commit: true`) gets them; anything else gets undefined and no diff is asked for.
// - The diff runs from the root's last_gate_commit (else baseRef) to the newest snapshot of workerAttempt(root, gate),
//   or to the work tree when that attempt has none. The lines name both and the fleet_git_diff call; no diff file.
// - Flags: changed executable config at every gate; changed paths no fact-sheet citation names once the root has a
//   gate commit. Each a group of whole-file worktree citations, at most GATE_FLAG_MAX, the rest counted in a line.
// - Changed paths are worker-chosen names: only ever citations (first-turn fences and caps them), never in `lines`.
// - A diff that fails (a pruned base ref) does not fail the launch: a line says the diff is unavailable, no flags.
// - gitDiffNames is the production DiffNames (wire.ts): tracked changes, plus untracked files when `to` is the work tree.

import type { FleetConfig, NodeDef } from '../config/types.ts';
import type { CitationGroup, TaskId } from '../domain.ts';
import { git, type GitEnv } from '../git/run.ts';
import { baseRef } from '../git/worktrees.ts';
import { escapeControls } from '../policy/citations.ts';
import { log } from '../util/log.ts';
import { matchExecutableConfig } from '../policy/paths.ts';
import type { Store } from '../store/store.ts';
import type { TaskRow } from '../store/tasks.ts';
import { namedPaths } from './named-paths.ts';

/** Worktree-relative paths changed between `from` and `to` in the root's clone; `to` null = the root's work tree. */
export type DiffNames = (root: TaskId, from: string, to: string | null) => Promise<string[]>;
export interface GateInputsDeps { store: Store; config: () => FleetConfig; diffNames: DiffNames }
export interface GateInputs { lines: string[]; groups: CitationGroup[] }

/** The most paths one flag group lists (G571). */
export const GATE_FLAG_MAX = 200;

/**
 * `git diff --name-only --no-renames -z` (a rename lists both names, a deletion its old one, G573) and, against the
 * work tree, the untracked files `git ls-files --others --exclude-standard` lists (G572: never `git add`ed).
 */
export async function gitDiffNames(e: GitEnv, from: string, to: string | null): Promise<string[]> {
  const z = (s: string): string[] => s.split('\0').filter((x) => x !== '');
  const changed = z((await git(e, ['diff', '--name-only', '--no-renames', '-z', from, ...(to === null ? [] : [to]), '--'])).stdout);
  return to !== null ? changed : [...changed, ...z((await git(e, ['ls-files', '--others', '--exclude-standard', '-z'])).stdout)];
}

export async function gateInputs(d: GateInputsDeps, task: TaskRow,
  o: { node: NodeDef | undefined; factSheet: CitationGroup[] | undefined }): Promise<GateInputs | undefined> {
  if (o.node?.function !== 'check' || o.node.commit !== true) return undefined;
  const root = task.root;
  const last = d.store.pipelines.get(root)?.last_gate_commit ?? null;
  const base = last ?? baseRef(root);
  const worker = d.store.snapshots.workerAttempt(root, task.id);
  const head = worker === undefined ? null : d.store.snapshots.forAttempt(worker).at(-1)?.ref ?? null;
  let changed: string[];
  try {
    changed = [...new Set(await d.diffNames(root, base, head))];
  } catch (error) {
    const why = escapeControls(error instanceof Error ? error.message : String(error)).slice(0, 300);
    log('warn', 'gate-inputs: the diff failed', { task: task.id, root, base, head, why });
    // git's error text can name work-tree paths (worker-chosen): it goes to the log only, never the turn (3g review).
    return { lines: [`The diff from ${base} to ${head ?? 'the work tree'} is unavailable (fleetd logged why).`], groups: [] };
  }

  const lines = head === null
    ? [`The change to judge runs from ${base} to the work tree (no snapshot yet): fleet_git_diff { "from": "${base}" } shows it.`]
    : [`The change to judge runs from ${base} to ${head}: fleet_git_diff { "from": "${base}", "to": "${head}" } shows it.`];
  const groups: CitationGroup[] = [];
  const flag = (paths: string[], header: string, what: string): void => {
    if (paths.length === 0) return;
    groups.push({ header, citations: paths.slice(0, GATE_FLAG_MAX).map((p) => ({ path: p })) });
    if (paths.length > GATE_FLAG_MAX) lines.push(`${paths.length - GATE_FLAG_MAX} more ${what} are left out of that list.`);
  };
  // G570: before the first gate commit the diff is the test writer's, which no fact sheet cites; a gate with no
  // fact-sheet input has nothing to cite against.
  if (last !== null && o.node.in?.includes('fact-sheet') === true) {
    const cited = new Set(namedPaths(o.factSheet ?? []));
    flag(changed.filter((p) => !cited.has(p)), 'Changed files the fact sheet never cites', 'changed files the fact sheet never cites');
  }
  const exec = d.config().policy.executable_config;
  flag(changed.filter((p) => matchExecutableConfig(p, exec) !== null), 'Changed files on the executable-config list', 'changed executable-config files');
  return { lines, groups };
}
