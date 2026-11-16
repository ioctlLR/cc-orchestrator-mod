// forge-sync: a `pr` project's target taken in from the forge into fleetd's clone (DESIGN §4 Merge, owner
// 2026-11-15: no hand-synced second copy of the repo). The rules are pinned in test/runners/forge-sync.test.ts;
// in short:
//
// - Only a project with land `pr` and a forge_remote; any other is `skipped` with no git.
// - The target is refused before any git when it is not a branch name or is fleetd's own (fleet, fleet/*).
// - `git fetch` of `+refs/heads/<target>:refs/fleet/forge/heads/<target>` from forge_remote, with the account's
//   credential helper (forge.ts credentialArgs), fsck on, no tags, no FETCH_HEAD, no submodules.
// - Then by the two heads: equal → same; the clone's target an ancestor of the forge's → `update-ref -m <msg>
//   refs/heads/<target> <forge> <old>` → moved (a refused update-ref reads again, ROUNDS times); the forge's an
//   ancestor of the clone's → ahead (nothing moves); neither → diverged (nothing moves; the caller's issue).
// - Never throws: a failed fetch or read is `failed` with the reason.

import type { FleetConfig } from '../config/types.ts';
import type { Paths } from '../daemon/paths.ts';
import type { ProjectKey, TaskId } from '../domain.ts';
import { branchProblem } from '../git/names.ts';
import { git, type GitEnv } from '../git/run.ts';
import type { Ports } from '../templates/ports.ts';
import { log } from '../util/log.ts';
import { cloneOf, credentialArgs, engineerOf, errText } from './forge.ts';

export type SyncOutcome =
  | { kind: 'skipped' }
  | { kind: 'same' | 'moved' | 'ahead'; head: string }   // head: the clone's target now
  | { kind: 'diverged'; clone: string; forge: string }
  | { kind: 'failed'; why: string };

const ROUNDS = 3;

/** Why the target may not be written by fleetd, or undefined. */
export function targetProblem(target: string): string | undefined {
  const bad = branchProblem(target);
  if (bad !== undefined) return bad;
  if (target === 'fleet' || target.startsWith('fleet/')) return `branch ${JSON.stringify(target)} is one of fleetd's own (fleet/*), never a merge target`;
  return undefined;
}

async function commitOf(e: GitEnv, ref: string): Promise<string | undefined> {
  const r = await git(e, ['rev-parse', '--verify', '-q', `${ref}^{commit}`], { okCodes: [0, 1] });
  const out = r.stdout.trim();
  return r.code === 0 && out !== '' ? out : undefined;
}

async function isAncestor(e: GitEnv, a: string, b: string): Promise<boolean> {
  return (await git(e, ['merge-base', '--is-ancestor', a, b], { okCodes: [0, 1] })).code === 0;
}

/** The project's target in its clone brought forward to the forge's; see the header. */
export async function syncTarget(p: Paths, cfg: FleetConfig, key: ProjectKey): Promise<SyncOutcome> {
  const project = cfg.projects.get(key);
  if (project?.merge?.land !== 'pr' || project.forge_remote === undefined) return { kind: 'skipped' };
  const target = project.merge.target;
  const bad = targetProblem(target);
  if (bad !== undefined) return { kind: 'failed', why: `the merge target is refused: ${bad}` };
  const env = cloneOf(p, key).env;
  const scratch = `refs/fleet/forge/heads/${target}`;
  const ref = `refs/heads/${target}`;
  try {
    await git(env, [
      ...credentialArgs(p, project.account, undefined, key),
      '-c', 'transfer.fsckObjects=true', '-c', 'fetch.fsckObjects=true',
      'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules',
      project.forge_remote, `+${ref}:${scratch}`,
    ]);
    const forge = await commitOf(env, scratch);
    if (forge === undefined) return { kind: 'failed', why: `the forge's ${target} was fetched but is not a commit` };
    for (let round = 0; round < ROUNDS; round++) {
      const old = await commitOf(env, ref);
      if (old === undefined) return { kind: 'failed', why: `the target ${target} is not a branch of the clone` };
      if (old === forge) return { kind: 'same', head: old };
      if (await isAncestor(env, forge, old)) return { kind: 'ahead', head: old };
      if (!await isAncestor(env, old, forge)) return { kind: 'diverged', clone: old, forge };
      try {
        await git(env, ['update-ref', '-m', `fleetd: take ${target} from the forge`, ref, forge, old]);
      } catch {
        continue;   // the old-value guard: the target moved since the check
      }
      return { kind: 'moved', head: forge };
    }
    return { kind: 'failed', why: `the target ${target} kept moving during ${ROUNDS} rounds` };
  } catch (e) {
    return { kind: 'failed', why: errText(e) };
  }
}

/** syncTarget, logged (with `root` when given), with one engineer issue per project on a divergence. Never throws. */
export async function syncAndReport(
  d: { paths: Paths; config: () => FleetConfig; issues: Pick<Ports, 'raiseIssue'> }, key: ProjectKey, root?: TaskId,
): Promise<SyncOutcome> {
  const o = await syncTarget(d.paths, d.config(), key).catch((e: unknown): SyncOutcome => ({ kind: 'failed', why: errText(e) }));
  if (o.kind === 'failed') log('warn', 'forge-sync: the target was not taken from the forge', { project: key, root, why: o.why });
  else if (o.kind === 'moved') log('info', 'forge-sync: the target moved to the forge\'s', { project: key, root, head: o.head });
  else if (o.kind === 'diverged') {
    log('warn', 'forge-sync: the clone\'s target and the forge\'s have diverged', { project: key, root, ...o });
    try {
      d.issues.raiseIssue({
        // One per project, not per spec: every spec of the project meets the same divergence.
        account: engineerOf(d.config()), kind: 'forge-diverged', standalone_key: `forge-diverged:${key}`,
        title: `${key}: the fleet's target and GitHub's have diverged`,
        text: `fleetd's clone of ${key} has its target at ${o.clone} and the forge at ${o.forge}; neither contains the other, so nothing was moved. Reconcile them on GitHub (or push the fleet's commits there), and the next sync takes the forge's.`,
      });
    } catch (e) {
      log('warn', 'forge-sync: the divergence issue was not raised', { project: key, error: errText(e) });
    }
  }
  return o;
}
