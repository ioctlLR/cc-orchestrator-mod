// 2b: spec and card worktrees and branches (STEP-2-PLAN §2.3 `Worktrees`, §3 2b; DESIGN §2 Work
// isolation, §2b Projects, §4 Templates, Commits and snapshots, Integrate, Cleanup; G43 as amended by
// G98; BUILD-STATUS "Still open for 2b").
//
// Seam (src/git/worktrees.ts):
//   export interface WorktreeRecord { worktree: string; branch: string; gitDir: string }
//   export interface Worktrees {
//     ensureSpec(specRoot: TaskId): Promise<WorktreeRecord>;
//     ensureCard(cardRoot: TaskId): Promise<WorktreeRecord>;
//     envFor(root: TaskId): GitEnv;                      // sync
//   }
//   export class GitWorktrees implements Worktrees {
//     constructor(d: { paths: Paths; store: Store; config: () => FleetConfig })   // config read per call
//   }
// Its git runs under env.ts's gitEnv (G43) and through run.ts's git() (G98): the fsmonitor row shows
// the ref reads do; the clone's hooks are silent under fleetd's env either way.
//
// Rules pinned here:
//   - Where: the root task's `project` names the clone `<paths.projects>/<key>` (2a) and the target,
//     `config().projects.get(key).merge.target` (DESIGN §12 merge.json). Spec and card worktrees alike
//     are `<paths.worktrees>/<key>/<root>`, the existing Paths field (`<state>/worktrees`).
//   - Spec: branch `fleet/spec/<specRoot>` at the clone's `refs/heads/<target>` when first ensured
//     (DESIGN §2). Card: branch `fleet/<cardRoot>` at the spec branch's head when ensureCard first runs,
//     which the scheduler does when the card becomes ready, so a card seeded before another card's
//     integrate but ensured after it sees that integrate (§2, §4 Integrate). A branch already ensured
//     is never moved by ensure. The card's spec is `tasks.get(pipelines.get(card).parent_task).root`;
//     ensureCard ensures the spec first when it has no record, since an implicit spec parent (§4
//     Templates, G5) has no spec node to do it (G155).
//   - No `branch.*` key ever enters the clone's config: branches start from local refs or with
//     `--no-track` (BUILD-STATUS "Still open for 2b"; `worktree add -b` from a remote-tracking ref
//     writes `branch.<n>.remote/merge`, outside G98's allowlist, and every later git() on the clone and
//     its worktrees would refuse). The control shows it.
//   - Records (§4 Record "worktree, branch -- the pipeline root's"): the root's `tasks.worktree`,
//     `tasks.branch` and a new `tasks.git_dir` (G154: added by a store migration, a new SCHEMA_V<n>
//     step in schema.sql.ts and migrate.ts's STEPS as the store versions its schema, never an edit to
//     SCHEMA_V1; read here with raw SQL so `npm run check` does not depend on TaskRow growing it):
//     the per-worktree admin dir `<clone>/worktrees/<name>`. git
//     picks and dedupes that name (a stale `1` makes the next one `11`), so it is recorded, never
//     derived. GIT_DIR must be that dir, not the clone: with the clone as GIT_DIR, HEAD and the index
//     are the clone's. envFor(root) is `gitEnv(paths, { gitDir, workTree })` from the record alone
//     (§4 Commits: never the worktree's `.git` file); it throws for an unknown task or no record.
//     ensure on a recorded root whose `.git` file a worker rewrote returns the record and does not
//     refuse (a refusal would let a worker stall its own pipeline), and nothing of the decoy runs.
//   - Idempotence and repair, with no record: (a) a worktree registered at the expected path with the
//     expected branch checked out is adopted, wherever the branch now points (a crash after `worktree
//     add`, before the record); (b) an existing branch with no worktree is taken only when it points at
//     the commit ensure would start it from and no worktree has it checked out (a crash inside `worktree
//     add -b`); (c) anything else is refused: a branch pointing elsewhere, the branch checked out at
//     another path, the path occupied. fleetd never moves or deletes a branch it has no record of.
//     With a record, ensure returns it; if the worktree dir is gone it is re-added at the same path on
//     the recorded branch, at the branch's head, leaving no stale admin entry. Repair rather than
//     refusal: every committed state is on the branch (gates) or under `refs/fleet/<root>/` (2c's
//     snapshots), so the dir holds nothing fleetd needs, and refusing would strand the pipeline with
//     no fleetd act to recover it.
//   - Concurrent ensure calls (the scheduler and resumeEffects) give one worktree each, spec included.
//   - Refusals reject with an Error naming the value at fault and write nothing: no record, no dir
//     under `<worktrees>`, no ref or admin dir in the clone.
//   - Nothing from the clone runs: hooks planted in `<clone>/hooks` (post-checkout and
//     reference-transaction fire on a plain `worktree add`) stay silent; a planted `core.fsmonitor`
//     makes ensure refuse through G98, with nothing run and nothing written.
//
// Left open: messages beyond the value named; modes of the dirs under `<worktrees>`; whether
// ensureSpec checks the template is `spec`; whether ensure rewrites a tampered `.git` file (envFor
// never reads it); a record whose branch was deleted (cleanup's, 6d); the bootstrap after creation
// (6b).
//
// Until src/git/worktrees.ts exists this file fails to import.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { GitWorktrees, type WorktreeRecord } from '../../src/git/worktrees.ts';
import { git, type GitEnv } from '../../src/git/run.ts';
import { gitEnv, ensureGitconfig } from '../../src/git/env.ts';
import { paths, type Paths } from '../../src/daemon/paths.ts';
import type { FleetConfig } from '../../src/config/types.ts';
import type { Store } from '../../src/store/store.ts';
import type { TaskId } from '../../src/domain.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { memoryStore, seedPipeline, seedTask } from '../helpers/store.ts';
import { loadHarnessConfig } from '../helpers/socket-client.ts';
import { commit, fleetClone, gitTry, markerLines, markerScript, plantHook, scaf, sh } from '../helpers/git-repo.ts';

const KEY = 'local/afward/scratch';        // the basic tree's project, merge target main
const OTHER = 'local/afward/scratch-two';  // merge target develop (overlay below)
const NO_MERGE = 'local/afward/none';      // a project with no merge.json

const MERGE_BODY = {
  unit_test: 'npm test', ecosystems: ['npm'], inputs: ['package.json'], build_scripts: [],
  network_exceptions: [], land: 'pr', remote: 'origin', ci_checks: ['test'], approval: 'report',
};

interface Fx {
  root: string; p: Paths; cfg: FleetConfig; store: Store; wt: GitWorktrees;
  clone: string; src: string; head: string; marker: string;
}

function fixture(): Fx {
  const root = tmpDir('fleetd-wt-');
  const p = paths({ stateDir: path.join(root, 'state'), configDir: path.join(root, 'config'), socket: path.join(root, 'run', 'fleetd.sock') });
  ensureGitconfig(p);
  const cfg = loadHarnessConfig(root, { overlay: { merge: { [OTHER]: { target: 'develop', ...MERGE_BODY } } } });
  assert.deepEqual(cfg.errors, [], 'harness: the config loads');
  assert.equal(cfg.projects.get(KEY)?.merge?.target, 'main', 'harness: the project targets main');
  const c = fleetClone(cloneOf(p, KEY), path.join(root, 'src'));
  const store = memoryStore();
  // Built while the config lacks every project, then the real one is set: config is read per call.
  let cur: FleetConfig = { ...cfg, projects: new Map() };
  const wt = new GitWorktrees({ paths: p, store, config: () => cur });
  cur = cfg;
  return { root, p, cfg, store, wt, ...c, marker: path.join(root, 'MARKER') };
}

const cloneOf = (p: Paths, key: string) => path.join(p.projects, ...key.split('/'));
const wtPath = (fx: Fx, root: TaskId, key = KEY) => path.join(fx.p.worktrees, ...key.split('/'), String(root));

function seedSpec(fx: Fx, project: string | null = KEY): { spec: TaskId; spawn: TaskId } {
  const spec = seedPipeline(fx.store, { template: 'spec', project });
  return { spec, spawn: seedTask(fx.store, spec, { node: 'cards', fn: 'spawn', state: 'running' }) };
}
const seedCard = (fx: Fx, spawn: TaskId | null) => seedPipeline(fx.store, { template: 'software', project: KEY, parent_task: spawn });

/** The root's record, straight from the row (git_dir is the new column, G154). */
function record(store: Store, id: TaskId): { worktree: string | null; branch: string | null; gitDir: string | null } {
  const r = store.db.prepare('SELECT worktree, branch, git_dir FROM tasks WHERE id = ?').get(id) as { worktree: string | null; branch: string | null; git_dir: string | null };
  return { worktree: r.worktree, branch: r.branch, gitDir: r.git_dir };
}

const ok = async (e: GitEnv, args: string[]) => (await git(e, args)).stdout.trim();
const adminDirs = (clone: string) => (fs.existsSync(path.join(clone, 'worktrees')) ? fs.readdirSync(path.join(clone, 'worktrees')).sort() : []);
const refs = (clone: string) => sh(clone, ['for-each-ref', '--format=%(refname) %(objectname)']);
const tree = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).map(String).sort() : []);

/** The admin dir git made for the worktree at `wt` (its `gitdir` file names `<wt>/.git`). */
function adminFor(clone: string, wt: string): string | undefined {
  return adminDirs(clone).map((n) => path.join(clone, 'worktrees', n))
    .find((d) => fs.readFileSync(path.join(d, 'gitdir'), 'utf8').trim() === path.join(wt, '.git'));
}

/** The clone's linked worktrees, from `git worktree list --porcelain`. */
function registered(clone: string): { worktree: string; branch?: string; prunable: boolean }[] {
  return sh(clone, ['worktree', 'list', '--porcelain']).split('\n\n').map((block) => {
    const lines = block.split('\n');
    const get = (k: string) => lines.find((l) => l.startsWith(`${k} `))?.slice(k.length + 1);
    return { worktree: get('worktree') ?? '', branch: get('branch'), prunable: lines.some((l) => l.startsWith('prunable')), bare: lines.includes('bare') };
  }).filter((w) => !w.bare).map(({ bare: _bare, ...w }) => w);
}

function assertNoBranchKeys(clone: string): void {
  const r = gitTry(clone, ['config', '--get-regexp', '^branch\\.']);
  assert.equal(r.stdout, '', `no branch.* key in the clone's config: ${r.stdout}`);
}

/** Everything a fresh, recorded worktree of `root` must be. */
async function assertWorktree(fx: Fx, root: TaskId, rec: WorktreeRecord, branch: string, at: string): Promise<void> {
  assert.deepEqual(Object.keys(rec).sort(), ['branch', 'gitDir', 'worktree']);
  assert.equal(rec.worktree, wtPath(fx, root));
  assert.equal(rec.branch, branch);
  assert.equal(path.dirname(rec.gitDir), path.join(fx.clone, 'worktrees'), 'the git dir is the per-worktree admin dir');
  assert.equal(fs.readFileSync(path.join(rec.gitDir, 'gitdir'), 'utf8').trim(), path.join(rec.worktree, '.git'));
  assert.deepEqual(record(fx.store, root), rec, 'the root records worktree, branch and git dir');
  assert.deepEqual(fx.wt.envFor(root), gitEnv(fx.p, { gitDir: rec.gitDir, workTree: rec.worktree }));
  const e = fx.wt.envFor(root);
  assert.equal(await ok(e, ['symbolic-ref', 'HEAD']), `refs/heads/${branch}`);
  assert.equal(await ok(e, ['rev-parse', 'HEAD']), at);
  assert.equal(fs.realpathSync(path.resolve(rec.worktree, await ok(e, ['rev-parse', '--git-common-dir']))), fs.realpathSync(fx.clone));
  assert.equal(await ok(e, ['status', '--porcelain']), '', 'checked out, clean');
  assert.equal(sh(fx.clone, ['rev-parse', `refs/heads/${branch}`]), at);
  assert.equal(registered(fx.clone).filter((w) => w.worktree === rec.worktree).length, 1, 'registered once');
  assertNoBranchKeys(fx.clone);
  assert.equal(await ok(gitEnv(fx.p, { gitDir: fx.clone }), ['rev-parse', '--is-bare-repository']), 'true', "G98: fleetd's git() still runs on the clone");
}

/** A new commit on `branch` in the clone, pushed from the source checkout. */
function advance(fx: Fx, files: Record<string, string>, branch = 'main'): string {
  const exists = gitTry(fx.src, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`]).status === 0;
  if (sh(fx.src, ['branch', '--show-current']) !== branch) sh(fx.src, ['checkout', '-q', ...(exists ? [branch] : ['-b', branch])]);
  const h = commit(fx.src, files, `advance ${branch}`);
  sh(fx.src, ['push', '-q', fx.clone, branch]);
  return h;
}

describe('ensureSpec: fleet/spec/<id> from the target (DESIGN §2)', { timeout: 60_000 }, () => {
  it('creates the branch at the target head and the worktree at <worktrees>/<key>/<root>, and records them', async () => {
    const fx = fixture();
    const { spec } = seedSpec(fx);
    const rec = await fx.wt.ensureSpec(spec);
    await assertWorktree(fx, spec, rec, `fleet/spec/${spec}`, fx.head);
    assert.equal(fs.readFileSync(path.join(rec.worktree, 'src', 'a.txt'), 'utf8'), 'a\n');
    assert.equal(rec.gitDir, adminFor(fx.clone, rec.worktree));
    assert.equal(fx.store.tasks.get(spec)?.worktree, rec.worktree);
    assert.equal(fx.store.tasks.get(spec)?.branch, rec.branch);
  });

  it("records git's own admin dir when git dedupes its name (never derived from the root id)", async () => {
    const fx = fixture();
    const { spec } = seedSpec(fx);
    sh(fx.clone, ['worktree', 'add', '-q', '-b', 'other', path.join(fx.root, 'x', String(spec)), 'main']);
    assert.ok(adminDirs(fx.clone).includes(String(spec)), 'harness: the name <spec> is taken');
    const rec = await fx.wt.ensureSpec(spec);
    await assertWorktree(fx, spec, rec, `fleet/spec/${spec}`, fx.head);
    assert.notEqual(path.basename(rec.gitDir), String(spec));
    assert.equal(rec.gitDir, adminFor(fx.clone, rec.worktree));
  });

  it('is idempotent: a second call, a moved target and a fresh instance over the same store all return the record', async () => {
    const fx = fixture();
    const { spec } = seedSpec(fx);
    const a = await fx.wt.ensureSpec(spec);
    assert.deepEqual(await fx.wt.ensureSpec(spec), a);
    const moved = advance(fx, { 'later.txt': 'later\n' });
    assert.deepEqual(await fx.wt.ensureSpec(spec), a);
    assert.equal(sh(fx.clone, ['rev-parse', `refs/heads/fleet/spec/${spec}`]), fx.head, 'the spec branch is not moved to the new target');
    assert.notEqual(moved, fx.head);
    const fresh = new GitWorktrees({ paths: fx.p, store: fx.store, config: () => fx.cfg });
    assert.deepEqual(fresh.envFor(spec), fx.wt.envFor(spec), 'envFor reads the stored record');
    assert.deepEqual(await fresh.ensureSpec(spec), a);
    assert.deepEqual(adminDirs(fx.clone), [path.basename(a.gitDir)]);
  });

  it('writes no branch.* key from a clone with remote-tracking refs; control: `worktree add -b` from one does, and G98 then refuses', async () => {
    const fx = fixture();
    sh(fx.clone, ['config', 'remote.origin.url', fx.src]);
    sh(fx.clone, ['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*']);
    sh(fx.clone, ['update-ref', 'refs/remotes/origin/main', fx.head]);
    await ok(gitEnv(fx.p, { gitDir: fx.clone }), ['rev-parse', 'HEAD']); // harness: G98 accepts remote.*
    const { spec, spawn } = seedSpec(fx);
    await assertWorktree(fx, spec, await fx.wt.ensureSpec(spec), `fleet/spec/${spec}`, fx.head);
    const card = seedCard(fx, spawn);
    await assertWorktree(fx, card, await fx.wt.ensureCard(card), `fleet/${card}`, fx.head);
    await ok(fx.wt.envFor(spec), ['status', '--porcelain']);
    await ok(fx.wt.envFor(card), ['status', '--porcelain']);

    sh(fx.clone, ['worktree', 'add', '-q', '-b', 'ctl', path.join(fx.root, 'ctl'), 'origin/main']);
    assert.match(sh(fx.clone, ['config', '--get-regexp', '^branch\\.']), /^branch\.ctl\.remote origin$/m, 'control: tracking was set up');
    await assert.rejects(git(gitEnv(fx.p, { gitDir: fx.clone }), ['rev-parse', 'HEAD']), /branch\.ctl\.(remote|merge)/);
    await assert.rejects(git(fx.wt.envFor(card), ['status']), /branch\.ctl\./, 'and on every worktree of the clone');
  });
});

describe('ensureCard: fleet/<root> from the spec head when the card becomes ready (DESIGN §2, §4)', { timeout: 60_000 }, () => {
  it('a card ensured after an integrate starts from it; a card already ensured is not moved', async () => {
    const fx = fixture();
    const { spec, spawn } = seedSpec(fx);
    const s = await fx.wt.ensureSpec(spec);
    const c1 = seedCard(fx, spawn);
    const c2 = seedCard(fx, spawn); // created before the integrate, ensured after it
    const r1 = await fx.wt.ensureCard(c1);
    await assertWorktree(fx, c1, r1, `fleet/${c1}`, fx.head);
    // Stand-in for 6c's integrate of c1: a commit on the spec branch in the spec worktree.
    const integrated = commit(s.worktree, { 'card1.txt': 'from card 1\n' }, 'integrate card 1');
    const r2 = await fx.wt.ensureCard(c2);
    await assertWorktree(fx, c2, r2, `fleet/${c2}`, integrated);
    assert.equal(fs.readFileSync(path.join(r2.worktree, 'card1.txt'), 'utf8'), 'from card 1\n');
    assert.deepEqual(await fx.wt.ensureCard(c1), r1);
    assert.equal(sh(fx.clone, ['rev-parse', `refs/heads/fleet/${c1}`]), fx.head, 'c1 stays where it started');
    assert.ok(!fs.existsSync(path.join(r1.worktree, 'card1.txt')));
  });

  it('the implicit spec parent of a direct card is ensured first, from the target, the same way (§4 Templates)', async () => {
    const fx = fixture();
    const { spec, spawn } = seedSpec(fx);
    fx.store.db.prepare('UPDATE pipelines SET implicit_parent = 1 WHERE root = ?').run(spec);
    const card = seedCard(fx, spawn);
    const r = await fx.wt.ensureCard(card);
    const s = record(fx.store, spec) as WorktreeRecord;
    assert.ok(s.worktree !== null, 'the spec parent now has its record');
    await assertWorktree(fx, spec, s, `fleet/spec/${spec}`, fx.head);
    await assertWorktree(fx, card, r, `fleet/${card}`, fx.head);
    assert.deepEqual(await fx.wt.ensureSpec(spec), s);
  });

  it('concurrent calls give one worktree per root, the spec included', async () => {
    const fx = fixture();
    const { spec, spawn } = seedSpec(fx);
    const c1 = seedCard(fx, spawn);
    const c2 = seedCard(fx, spawn);
    const [a, b, c] = await Promise.all([fx.wt.ensureCard(c1), fx.wt.ensureCard(c1), fx.wt.ensureCard(c2)]);
    assert.deepEqual(a, b);
    await assertWorktree(fx, c1, a, `fleet/${c1}`, fx.head);
    await assertWorktree(fx, c2, c, `fleet/${c2}`, fx.head);
    await assertWorktree(fx, spec, record(fx.store, spec) as WorktreeRecord, `fleet/spec/${spec}`, fx.head);
    assert.equal(adminDirs(fx.clone).length, 3);
  });
});

describe('crash repair', { timeout: 60_000 }, () => {
  const rows: { name: string; branch: (r: TaskId) => string; root: (fx: Fx) => Promise<{ root: TaskId; at: string }>; ensure: (fx: Fx, r: TaskId) => Promise<WorktreeRecord> }[] = [
    {
      name: 'spec: `worktree add` done, record not written, the target moved since: adopted where it is',
      branch: (r) => `fleet/spec/${r}`,
      root: async (fx) => {
        const { spec } = seedSpec(fx);
        sh(fx.clone, ['worktree', 'add', '-q', '-b', `fleet/spec/${spec}`, wtPath(fx, spec), 'main']);
        advance(fx, { 'after-crash.txt': 'x\n' });
        return { root: spec, at: fx.head };
      },
      ensure: (fx, r) => fx.wt.ensureSpec(r),
    },
    {
      name: 'card: `worktree add` done, record not written',
      branch: (r) => `fleet/${r}`,
      root: async (fx) => {
        const { spec, spawn } = seedSpec(fx);
        await fx.wt.ensureSpec(spec);
        const card = seedCard(fx, spawn);
        sh(fx.clone, ['worktree', 'add', '-q', '-b', `fleet/${card}`, wtPath(fx, card), `fleet/spec/${spec}`]);
        return { root: card, at: fx.head };
      },
      ensure: (fx, r) => fx.wt.ensureCard(r),
    },
    {
      name: 'spec: the branch was created at the target, the worktree never was',
      branch: (r) => `fleet/spec/${r}`,
      root: async (fx) => {
        const { spec } = seedSpec(fx);
        sh(fx.clone, ['branch', `fleet/spec/${spec}`, 'main']);
        return { root: spec, at: fx.head };
      },
      ensure: (fx, r) => fx.wt.ensureSpec(r),
    },
  ];
  for (const row of rows) {
    it(row.name, async () => {
      const fx = fixture();
      const { root, at } = await row.root(fx);
      const rec = await row.ensure(fx, root);
      await assertWorktree(fx, root, rec, row.branch(root), at);
      assert.equal(rec.gitDir, adminFor(fx.clone, rec.worktree), "the record names git's own admin dir");
      assert.equal(registered(fx.clone).filter((w) => w.branch === `refs/heads/${row.branch(root)}`).length, 1);
    });
  }

  it('a recorded worktree whose dir is gone is re-added at the branch head, with no stale admin entry', async () => {
    const fx = fixture();
    const { spec } = seedSpec(fx);
    const a = await fx.wt.ensureSpec(spec);
    const gate = commit(a.worktree, { 'gate.txt': 'gated\n' }, 'stand-in for a gate commit');
    fs.rmSync(a.worktree, { recursive: true, force: true });
    const b = await fx.wt.ensureSpec(spec);
    assert.equal(b.worktree, a.worktree);
    await assertWorktree(fx, spec, b, a.branch, gate);
    assert.equal(fs.readFileSync(path.join(b.worktree, 'gate.txt'), 'utf8'), 'gated\n');
    assert.deepEqual(registered(fx.clone).map((w) => w.prunable), [false]);
    assert.deepEqual(adminDirs(fx.clone), [path.basename(b.gitDir)]);
  });
});

describe("envFor: from the records only, never the worktree's .git file (DESIGN §4 Commits)", { timeout: 60_000 }, () => {
  it('throws for a root with no record and for an unknown task', () => {
    const fx = fixture();
    const { spec } = seedSpec(fx);
    assert.throws(() => fx.wt.envFor(spec));
    assert.throws(() => fx.wt.envFor(99_999));
  });

  it('a .git file rewritten to a decoy changes nothing, and nothing of the decoy runs', async () => {
    const fx = fixture();
    const { spec } = seedSpec(fx);
    const a = await fx.wt.ensureSpec(spec);
    const before = fx.wt.envFor(spec);
    const decoy = scaf(path.join(fx.root, 'decoy'), { files: { 'decoy.txt': 'decoy\n' } });
    for (const h of ['post-checkout', 'reference-transaction', 'post-index-change']) plantHook(path.join(decoy.gitDir, 'hooks'), h, fx.marker);
    sh(decoy.dir, ['config', 'core.fsmonitor', markerScript(path.join(fx.root, 'decoy-fsm.sh'), fx.marker, 'fsmonitor')]);
    fs.writeFileSync(path.join(a.worktree, '.git'), `gitdir: ${decoy.gitDir}\n`);
    assert.equal(sh(a.worktree, ['rev-parse', 'HEAD']), decoy.head, 'control: plain git follows the rewritten .git file');
    gitTry(a.worktree, ['status', '--porcelain']);
    assert.ok(markerLines(fx.marker).length > 0, "control: the decoy's plants fire");
    fs.rmSync(fx.marker);
    const decoyRefs = refs(decoy.dir);

    assert.deepEqual(fx.wt.envFor(spec), before);
    assert.deepEqual(await fx.wt.ensureSpec(spec), a);
    assert.deepEqual(fx.wt.envFor(spec), before);
    assert.equal(await ok(fx.wt.envFor(spec), ['rev-parse', 'HEAD']), fx.head);
    assert.equal(await ok(fx.wt.envFor(spec), ['rev-parse', '--git-dir']), a.gitDir);
    await ok(fx.wt.envFor(spec), ['status', '--porcelain']);
    assert.deepEqual(markerLines(fx.marker), []);
    assert.equal(refs(decoy.dir), decoyRefs);
  });
});

describe('refusals write nothing', { timeout: 60_000 }, () => {
  const rows: { name: string; setup: (fx: Fx) => Promise<{ call: () => Promise<unknown>; err: RegExp; clone?: string }> }[] = [
    { name: 'an unknown project', setup: async (fx) => {
      const { spec } = seedSpec(fx, 'local/afward/nope');
      return { call: () => fx.wt.ensureSpec(spec), err: /local\/afward\/nope/ };
    } },
    { name: 'a root with no project', setup: async (fx) => {
      const { spec } = seedSpec(fx, null);
      return { call: () => fx.wt.ensureSpec(spec), err: /project/i };
    } },
    { name: 'a project with no merge.json (no target)', setup: async (fx) => {
      fleetClone(cloneOf(fx.p, NO_MERGE), path.join(fx.root, 'src-none'));
      const { spec } = seedSpec(fx, NO_MERGE);
      return { call: () => fx.wt.ensureSpec(spec), err: /local\/afward\/none/, clone: cloneOf(fx.p, NO_MERGE) };
    } },
    { name: 'a project with no clone', setup: async (fx) => {
      const { spec } = seedSpec(fx, OTHER);
      return { call: () => fx.wt.ensureSpec(spec), err: /scratch-two/ };
    } },
    { name: 'the target branch missing in the clone', setup: async (fx) => {
      const clone = fleetClone(cloneOf(fx.p, OTHER), path.join(fx.root, 'src-two')).clone;
      const { spec } = seedSpec(fx, OTHER);
      return { call: () => fx.wt.ensureSpec(spec), err: /develop/, clone };
    } },
    { name: 'fleet/spec/<id> exists, pointing elsewhere', setup: async (fx) => {
      const side = advance(fx, { 'side.txt': 's\n' }, 'side');
      const { spec } = seedSpec(fx);
      sh(fx.clone, ['branch', `fleet/spec/${spec}`, side]);
      return { call: () => fx.wt.ensureSpec(spec), err: new RegExp(`fleet/spec/${spec}`) };
    } },
    { name: 'fleet/<card> exists, pointing elsewhere', setup: async (fx) => {
      const side = advance(fx, { 'side.txt': 's\n' }, 'side');
      const { spec, spawn } = seedSpec(fx);
      await fx.wt.ensureSpec(spec);
      const card = seedCard(fx, spawn);
      sh(fx.clone, ['branch', `fleet/${card}`, side]);
      return { call: () => fx.wt.ensureCard(card), err: new RegExp(`fleet/${card}\\b`) };
    } },
    { name: 'fleet/spec/<id> at the target but checked out at another path', setup: async (fx) => {
      const { spec } = seedSpec(fx);
      sh(fx.clone, ['worktree', 'add', '-q', '-b', `fleet/spec/${spec}`, path.join(fx.root, 'elsewhere'), 'main']);
      return { call: () => fx.wt.ensureSpec(spec), err: new RegExp(`fleet/spec/${spec}`) };
    } },
    { name: 'the worktree path registered as a worktree on another branch', setup: async (fx) => {
      const { spec } = seedSpec(fx);
      sh(fx.clone, ['worktree', 'add', '-q', '-b', 'other', wtPath(fx, spec), 'main']);
      return { call: () => fx.wt.ensureSpec(spec), err: new RegExp(`${wtPath(fx, spec).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}|fleet/spec/${spec}`) };
    } },
    { name: 'the worktree path occupied by a plain dir', setup: async (fx) => {
      const { spec } = seedSpec(fx);
      fs.mkdirSync(wtPath(fx, spec), { recursive: true });
      fs.writeFileSync(path.join(wtPath(fx, spec), 'keep.txt'), 'mine\n');
      return { call: () => fx.wt.ensureSpec(spec), err: new RegExp(wtPath(fx, spec).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')) };
    } },
    { name: 'ensureSpec on a node task (not a root)', setup: async (fx) => {
      const { spawn } = seedSpec(fx);
      return { call: () => fx.wt.ensureSpec(spawn), err: new RegExp(`\\b${spawn}\\b`) };
    } },
    { name: 'ensureCard on a root with no spec parent', setup: async (fx) => {
      const card = seedCard(fx, null);
      return { call: () => fx.wt.ensureCard(card), err: new RegExp(`\\b${card}\\b`) };
    } },
  ];
  for (const row of rows) {
    it(row.name, async () => {
      const fx = fixture();
      const { call, err, clone = fx.clone } = await row.setup(fx);
      const before = { refs: refs(clone), admin: adminDirs(clone), tree: tree(fx.p.worktrees), config: sh(clone, ['config', '--list', '--local']) };
      const ids = (fx.store.db.prepare('SELECT id FROM tasks').all() as { id: number }[]).map((r) => r.id);
      const recs = ids.map((id) => record(fx.store, id));
      await assert.rejects(call(), err);
      assert.deepEqual({ refs: refs(clone), admin: adminDirs(clone), tree: tree(fx.p.worktrees), config: sh(clone, ['config', '--list', '--local']) }, before);
      assert.deepEqual(ids.map((id) => record(fx.store, id)), recs, 'no record written');
    });
  }
});

describe('nothing from the clone runs during ensure (G43, G98)', { timeout: 60_000 }, () => {
  it('planted hooks stay silent (control: they fire on a plain add); a planted fsmonitor is refused, unrun', async () => {
    const fx = fixture();
    for (const h of ['post-checkout', 'reference-transaction', 'post-index-change', 'post-commit']) plantHook(path.join(fx.clone, 'hooks'), h, fx.marker);
    const { spec, spawn } = seedSpec(fx);
    const s = await fx.wt.ensureSpec(spec);
    const c1 = seedCard(fx, spawn);
    await fx.wt.ensureCard(c1);
    assert.deepEqual(await fx.wt.ensureSpec(spec), s);
    assert.deepEqual(markerLines(fx.marker), []);
    const ctl = path.join(fx.root, 'ctl');
    sh(fx.clone, ['worktree', 'add', '-q', '-b', 'ctl', ctl, 'main']);
    assert.ok(markerLines(fx.marker).includes('post-checkout') && markerLines(fx.marker).includes('reference-transaction'), 'control: the hooks fire under plain git');
    fs.rmSync(fx.marker);

    sh(fx.clone, ['config', 'core.fsmonitor', markerScript(path.join(fx.root, 'fsm.sh'), fx.marker, 'fsmonitor')]);
    gitTry(ctl, ['status', '--porcelain']);
    assert.ok(markerLines(fx.marker).includes('fsmonitor'), 'control: the fsmonitor runs under plain git');
    fs.rmSync(fx.marker);
    const c2 = seedCard(fx, spawn);
    const before = { refs: refs(fx.clone), admin: adminDirs(fx.clone), tree: tree(fx.p.worktrees) };
    await assert.rejects(fx.wt.ensureCard(c2), /core\.fsmonitor/);
    await assert.rejects(fx.wt.ensureSpec(spec).then(() => git(fx.wt.envFor(spec), ['status'])), /core\.fsmonitor/);
    assert.deepEqual(markerLines(fx.marker), []);
    assert.deepEqual({ refs: refs(fx.clone), admin: adminDirs(fx.clone), tree: tree(fx.p.worktrees) }, before);
    assert.equal(record(fx.store, c2).worktree, null);
  });
});

// Implementation review 1 (2b): a `worktree add` killed mid-checkout, locked entries, a leaf the
// worker swapped, and git's DWIM of a vanished branch.
describe('review 1: locked entries, swapped leaves, no tracking (2b impl review 1)', { timeout: 60_000 }, () => {
  /** A worktree of `branch` at the root's path as a killed `worktree add` leaves it: locked, no index, a partial tree. */
  function killedAdd(fx: Fx, root: TaskId, branch: string, from = 'main'): string {
    const w = wtPath(fx, root);
    sh(fx.clone, ['worktree', 'add', '-q', '--no-track', '-b', branch, w, from]);
    const admin = adminFor(fx.clone, w)!;
    fs.writeFileSync(path.join(admin, 'locked'), 'initializing');
    fs.rmSync(path.join(admin, 'index'));
    fs.rmSync(path.join(w, 'README.md'));
    assert.match(sh(fx.clone, ['worktree', 'list', '--porcelain']), /^locked initializing$/m, 'harness: git lists it locked');
    return w;
  }

  it('no record, a locked half checkout at the start commit: removed and added again, clean and whole', async () => {
    const fx = fixture();
    const { spec } = seedSpec(fx);
    killedAdd(fx, spec, `fleet/spec/${spec}`);
    const rec = await fx.wt.ensureSpec(spec);
    await assertWorktree(fx, spec, rec, `fleet/spec/${spec}`, fx.head);
    assert.equal(fs.readFileSync(path.join(rec.worktree, 'README.md'), 'utf8'), 'hello\n');
    assert.ok(!fs.existsSync(path.join(rec.gitDir, 'locked')), 'unlocked');
    assert.deepEqual(adminDirs(fx.clone), [path.basename(rec.gitDir)]);
  });

  it('no record, a locked half checkout whose branch moved: refused naming the lock, nothing written', async () => {
    const fx = fixture();
    const side = advance(fx, { 'side.txt': 's\n' }, 'side');
    const { spec } = seedSpec(fx);
    killedAdd(fx, spec, `fleet/spec/${spec}`, side);
    const before = { refs: refs(fx.clone), admin: adminDirs(fx.clone), tree: tree(fx.p.worktrees), list: sh(fx.clone, ['worktree', 'list', '--porcelain']) };
    await assert.rejects(fx.wt.ensureSpec(spec), /locked/);
    assert.deepEqual({ refs: refs(fx.clone), admin: adminDirs(fx.clone), tree: tree(fx.p.worktrees), list: sh(fx.clone, ['worktree', 'list', '--porcelain']) }, before);
    assert.equal(record(fx.store, spec).worktree, null);
  });

  it('no record, a locked entry whose dir is gone: added again, and a second ensure returns the record', async () => {
    const fx = fixture();
    const { spec } = seedSpec(fx);
    const w = wtPath(fx, spec);
    sh(fx.clone, ['worktree', 'add', '-q', '--no-track', '-b', `fleet/spec/${spec}`, w, 'main']);
    sh(fx.clone, ['worktree', 'lock', w]);
    fs.rmSync(w, { recursive: true, force: true });
    const rec = await fx.wt.ensureSpec(spec);
    await assertWorktree(fx, spec, rec, `fleet/spec/${spec}`, fx.head);
    assert.deepEqual(await fx.wt.ensureSpec(spec), rec);
    assert.deepEqual(registered(fx.clone).map((x) => x.prunable), [false]);
  });

  it('a record whose dir is gone and whose admin entry is locked: re-added at the branch head', async () => {
    const fx = fixture();
    const { spec } = seedSpec(fx);
    const a = await fx.wt.ensureSpec(spec);
    const gate = commit(a.worktree, { 'gate.txt': 'gated\n' }, 'stand-in for a gate commit');
    fs.writeFileSync(path.join(a.gitDir, 'locked'), 'held');
    fs.rmSync(a.worktree, { recursive: true, force: true });
    const b = await fx.wt.ensureSpec(spec);
    await assertWorktree(fx, spec, b, a.branch, gate);
    assert.deepEqual(adminDirs(fx.clone), [path.basename(b.gitDir)]);
  });

  const swaps: { name: string; swap: (fx: Fx, rec: WorktreeRecord) => void; err: (fx: Fx, rec: WorktreeRecord) => RegExp }[] = [
    { name: 'the recorded leaf replaced by a symlink to another dir', swap: (fx, rec) => {
      const elsewhere = path.join(fx.root, 'elsewhere');
      fs.mkdirSync(elsewhere);
      fs.rmSync(rec.worktree, { recursive: true, force: true });
      fs.symlinkSync(elsewhere, rec.worktree);
    }, err: (_fx, rec) => new RegExp(rec.worktree.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')) },
    { name: 'the recorded leaf replaced by a dangling symlink', swap: (fx, rec) => {
      fs.rmSync(rec.worktree, { recursive: true, force: true });
      fs.symlinkSync(path.join(fx.root, 'nowhere'), rec.worktree);
    }, err: (_fx, rec) => new RegExp(rec.worktree.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')) },
    { name: "the admin dir's gitdir naming another worktree", swap: (fx, rec) => {
      fs.writeFileSync(path.join(rec.gitDir, 'gitdir'), `${path.join(fx.root, 'other', '.git')}\n`);
    }, err: (_fx, rec) => new RegExp(rec.gitDir.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')) },
  ];
  for (const row of swaps) {
    it(`a recorded root with ${row.name}: refused, not returned`, async () => {
      const fx = fixture();
      const { spec } = seedSpec(fx);
      const a = await fx.wt.ensureSpec(spec);
      row.swap(fx, a);
      const before = { refs: refs(fx.clone), admin: adminDirs(fx.clone) };
      await assert.rejects(fx.wt.ensureSpec(spec), row.err(fx, a));
      assert.deepEqual({ refs: refs(fx.clone), admin: adminDirs(fx.clone) }, before);
      assert.deepEqual(record(fx.store, spec), a, 'the record is kept');
    });
  }

  it("fleetd's git never sets up tracking: a branch DWIMed from a remote-tracking ref writes no branch.* key", async () => {
    const fx = fixture();
    sh(fx.clone, ['config', 'remote.origin.url', fx.src]);
    sh(fx.clone, ['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*']);
    sh(fx.clone, ['update-ref', 'refs/remotes/origin/feature', fx.head]);
    const ce = gitEnv(fx.p, { gitDir: fx.clone });
    await git(ce, ['worktree', 'add', '-q', path.join(fx.root, 'dwim'), 'feature']);
    assert.equal(sh(fx.clone, ['rev-parse', 'refs/heads/feature']), fx.head, 'harness: git DWIMed the local branch');
    assertNoBranchKeys(fx.clone);
    await ok(ce, ['rev-parse', 'HEAD']);
  });
});
