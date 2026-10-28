// The rig shared by 6c's integrate tests (test/runners/integrate{,-conflict}.test.ts). Not a test file. It
// imports src/runners/integrate.ts, so only the integrate tests use it (test-run.test.ts never does).
//
// rig(): an Integrate over the real 6a ScriptRunner (fixture-6c.ts's fake bwrap) whose runner is wrapped:
// each exclusive() frame is recorded as a window of the git shim's log ({ root, from, to }), and each run's
// RunSpec is kept; hold/free/run entries go to the fake bootstrap's `order` beside its resyncs.

import assert from 'node:assert/strict';
import { Integrate } from '../../src/runners/integrate.ts';
import { ScriptRunner, type RunSpec } from '../../src/runners/run.ts';
import type { TaskId } from '../../src/domain.ts';
import { fakeBootstrap, fleetGit, gitRuns, type FakeBootstrap, type Fx, type GitShim } from './fixture-6c.ts';

export const HOOKS = ['pre-merge-commit', 'post-merge', 'pre-commit', 'commit-msg', 'prepare-commit-msg', 'post-commit', 'post-checkout', 'reference-transaction', 'post-index-change'];

export interface Rig { integ: Integrate; runs: RunSpec[]; windows: { root: TaskId; from: number; to: number }[]; boot: FakeBootstrap }
export function rig(g: GitShim, fx: Fx, boot: FakeBootstrap = fakeBootstrap()): Rig {
  const real = new ScriptRunner({ paths: fx.p, worktrees: fx.wt, home: fx.home, bwrap: fx.bwrap });
  const r: Rig = { integ: undefined as unknown as Integrate, runs: [], windows: [], boot };
  const runner = {
    exclusive: <T>(root: TaskId, fn: () => Promise<T>): Promise<T> => real.exclusive(root, async () => {
      const from = gitRuns(g).length;
      boot.order.push(`hold:${root}`);
      try { return await fn(); } finally { r.windows.push({ root, from, to: gitRuns(g).length }); boot.order.push(`free:${root}`); }
    }),
    run: (spec: RunSpec) => { r.runs.push(spec); boot.order.push(`run:${spec.root}`); return real.run(spec); },
  };
  r.integ = new Integrate({ paths: fx.p, store: fx.store, config: () => fx.cfg, worktrees: fx.wt, runner, bootstrap: boot, artifacts: fx.artifacts, issues: fx.issues });
  return r;
}

/** fleetd's merges of a commit into the spec worktree (not --abort, --quit, --continue). */
export const merges = (g: GitShim, fx: Fx, sp: { rec: { gitDir: string } }) =>
  fleetGit(g, fx, sp.rec.gitDir).filter((x) => x.args[0] === 'merge' && !x.args.some((a) => ['--abort', '--quit', '--continue'].includes(a)));

/** I1: every fleetd merge, commit-tree, update-ref, read-tree and clean on the spec's git dir is inside an exclusive(spec) window. */
export function assertUnderMutex(g: GitShim, fx: Fx, r: Rig, sp: { root: TaskId; rec: { gitDir: string } }): void {
  const mine = r.windows.filter((w) => w.root === sp.root).sort((a, b) => a.from - b.from);
  for (let k = 1; k < mine.length; k++) assert.ok(mine[k]!.from >= mine[k - 1]!.to, 'two holds of the spec never overlap');
  for (const x of fleetGit(g, fx, sp.rec.gitDir).filter((y) => ['merge', 'commit-tree', 'update-ref', 'read-tree', 'clean'].includes(y.args[0]!))) {
    assert.ok(mine.some((w) => w.from <= x.i && x.i < w.to), `git ${x.args.join(' ')} ran inside exclusive(spec ${sp.root})`);
  }
}
