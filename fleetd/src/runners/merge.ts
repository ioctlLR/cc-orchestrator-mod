// merge: the spec's `merge` node, script:merge, and the forge poll that counts a PR merged on the forge as
// the approval (STEP-2-PLAN §3 6d; DESIGN §4 Merge, §2b "Git through fleetd" branch rules, §12 merge.json;
// STEP-4-PLAN G68 with G88, G119–G121, G138; G43). The rules are pinned in the header of
// test/runners/merge.test.ts; in short:
//
// - The target is refused before any git when it is not a valid branch name or is fleetd's own (`fleet`
//   or under `fleet/`): the merge writes only refs/heads/<target>, and only forward.
// - build: the ancestor check first, in the clone. The target already holding the spec head (at it or past
//   it) is merged with nothing written. The target an ancestor of the spec head → `update-ref -m <msg>
//   refs/heads/<target> <spec head> <old head>` in the clone (no work tree); a refused update-ref (the
//   target moved after the check) reads the target again and goes round once more. Then one ff request for
//   the pipeline's account when the project has a checkout, deduped by root, target and head (a re-run, or a
//   crash between the update-ref and the request, gets exactly one).
// - Neither (the target moved): it is taken into the spec branch (`git merge --no-ff` in the spec worktree,
//   under the spec root's mutex): clean → target-taken with the merge commit; a conflict → target-conflict
//   naming the files, merge aborted, so the spec branch and its worktree are as before.
// - pr: the forge first, with the project's account's token. A PR MERGED at the spec head is merged (the
//   approval, §4 Merge), at another head failed; a closed or fork PR failed. Only an OPEN PR gets the
//   clone's checks as above (contained → merged, moved → taken in), then, at the spec head only,
//   `gh pr merge <number> --merge --match-head-commit <spec head>`; a refusal is failed with a report.
//   An open PR behind the spec head (a take-in whose event a restart lost) is stale-land: relanded, like target-taken.
//   Before the checks the forge's target is synced: a failed read is `retry` (no event: the scheduler runs the act
//   again with backoff), a divergence failed; just before `gh pr merge` the PR's baseRefOid must still be the fetched
//   forge head, else `retry`.
// - build: before the update-ref, the latest done land's qa-runs[] head must be the spec head, else stale-land
//   (relanded): a take-in whose event a restart lost never reaches the target unQA'd. No land recorded: as before.
// - pr, the forge's target (forge-sync.ts, DESIGN §4 Merge, 2026-11-15): taken into the clone before the open PR's
//   checks and after a merge (either kind); after a merge, one ff request at the clone's target when it equals the
//   forge's. Best-effort: a failed sync changes no outcome.
// - pollForge: each user check with `approval: merge` (by its pipeline's template_def) in needs-approval on
//   a pr project whose PR is MERGED on the forge at the spec branch's head gets user-check accept by the
//   pipeline's account; merged at another head it is no approval.
// - run() delivers nothing; mergeEvent() maps an outcome to the engine's event: target-taken is a failed script with
//   `reland` (routing appends the template's land again: land, QA, merge approval, merge); target-conflict, with no
//   project-judge route yet (G241), a failed script with a report, so it escalates to the user as script-failed.

import fs from 'node:fs';
import path from 'node:path';
import type { FleetConfig, MergeConfig } from '../config/types.ts';
import type { Paths } from '../daemon/paths.ts';
import type { AccountName, ProjectKey, TaskId } from '../domain.ts';
import { git, type GitEnv } from '../git/run.ts';
import { recordBase, type Worktrees } from '../git/worktrees.ts';
import type { Store } from '../store/store.ts';
import type { TaskRow } from '../store/tasks.ts';
import { WakeRepo } from '../store/wakes.ts';
import type { EngineEvent } from '../templates/engine.ts';
import type { Ports } from '../templates/ports.ts';
import type { Clock, TimerHandle } from '../util/clock.ts';
import { log } from '../util/log.ts';
import type { WakeQueue } from '../wakes/queue.ts';
import { latestDoneDeclaring } from '../templates/artifacts.ts';
import { cloneOf, engineerOf, errText, gh, githubToken, repoOf, writeReport } from './forge.ts';
import { syncAndReport, targetProblem, type SyncOutcome } from './forge-sync.ts';
import type { ScriptRunner } from './run.ts';

export type MergeOutcome =
  | { kind: 'merged'; head: string; ff?: number }
  | { kind: 'target-taken'; head: string }
  | { kind: 'stale-land'; landed: string; head: string }   // the last land (PR head, or build) is behind the spec head
  | { kind: 'retry'; why: string }                           // pr: the forge could not be read as needed; run again later
  | { kind: 'target-conflict'; files: string[] }
  | { kind: 'failed'; report: string };

export interface MergeDeps {
  paths: Paths; store: Store; config: () => FleetConfig;
  worktrees: Pick<Worktrees, 'ensureSpec' | 'envFor'>;
  runner: Pick<ScriptRunner, 'exclusive'>;
  wakes: Pick<WakeQueue, 'requestFf'>;
  /** The latest land's `qa-runs[]`: the head QA ran on (build mode's check before moving the target). */
  artifacts: Pick<Ports, 'readArtifact'>;
  issues: Pick<Ports, 'raiseIssue'>;
  events: { handle(ev: EngineEvent): Promise<void> };
  clock: Clock; intervalMs: number;
}

export function mergeEvent(task: TaskRow, o: MergeOutcome): EngineEvent | null {
  // No event: the scheduler's stall runs the act again with backoff (G613); the task stays running.
  if (o.kind === 'retry') return null;
  if (o.kind === 'merged') return { kind: 'script', task: task.id, ok: true };
  if (o.kind === 'failed') return { kind: 'script', task: task.id, ok: false, report: o.report };
  // G241: the spec branch changed after QA, so routing sends it back through land and QA (then merge approval).
  if (o.kind === 'target-taken') {
    return { kind: 'script', task: task.id, ok: false, reland: true, report: `the merge target moved since QA and was merged into the spec branch (now ${o.head}): QA it again before merging` };
  }
  if (o.kind === 'stale-land') {
    return { kind: 'script', task: task.id, ok: false, reland: true, report: `the last land was at ${o.landed}, behind the spec head ${o.head}: land and QA it again before merging` };
  }
  // No project-judge route yet (G241's other half): the user decides; never left running with no event.
  return { kind: 'script', task: task.id, ok: false, report: `the merge target moved since QA and conflicts with the spec branch in: ${o.files.join(', ')}` };
}

/** How many times the check and update-ref go round when the target keeps moving forward. */
const ROUNDS = 3;

interface Where {
  root: TaskId; key: ProjectKey; account: AccountName; pipelineAccount: AccountName; merge: MergeConfig; checkout?: string;
}

/** Whether commit `a` is an ancestor of (or is) commit `b`, in the clone. */
async function isAncestor(e: GitEnv, a: string, b: string): Promise<boolean> {
  return (await git(e, ['merge-base', '--is-ancestor', a, b], { okCodes: [0, 1] })).code === 0;
}

/** The target already holds the spec head (someone moved it there or past it): merged, with nothing written. */
function contained(task: TaskRow, w: { root: TaskId; merge: MergeConfig }, head: string): MergeOutcome {
  log('info', 'merge: the target already contains the spec head', { task: task.id, root: w.root, target: w.merge.target, head });
  return { kind: 'merged', head };
}

async function commitOf(e: GitEnv, ref: string): Promise<string | undefined> {
  const r = await git(e, ['rev-parse', '--verify', '-q', `${ref}^{commit}`], { okCodes: [0, 1] });
  const out = r.stdout.trim();
  return r.code === 0 && out !== '' ? out : undefined;
}

export class Merge {
  readonly #d: MergeDeps;
  readonly #ff: WakeRepo;
  #timer: TimerHandle | undefined;
  #polling = false;

  constructor(d: MergeDeps) {
    this.#d = d;
    this.#ff = new WakeRepo(d.store);
  }

  async run(task: TaskRow): Promise<MergeOutcome> {
    const fail = (text: string): MergeOutcome => {
      const report = writeReport(this.#d.paths, task.id, 'merge', `merge of spec ${task.root}: ${text}`);
      log('warn', 'merge: failed', { task: task.id, root: task.root, report });
      return { kind: 'failed', report };
    };
    const w = this.#where(task);
    if (typeof w === 'string') return fail(w);
    const target = w.merge.target;
    const bad = targetProblem(target);
    if (bad !== undefined) return fail(`project ${w.key}: its merge target is refused: ${bad}`);
    const rec = await this.#d.worktrees.ensureSpec(w.root);
    const env = cloneOf(this.#d.paths, w.key).env;
    const targetRef = `refs/heads/${target}`;
    // pr: the forge first (a PR merged there is the approval); only an open PR meets the clone's checks.
    if (w.merge.land === 'pr') return this.#pr(task, w, rec.branch, env, fail);
    for (let round = 0; round < ROUNDS; round++) {
      const spec = await commitOf(env, `refs/heads/${rec.branch}`);
      if (spec === undefined) return fail(`the spec branch ${rec.branch} is not in the clone of ${w.key}`);
      const old = await commitOf(env, targetRef);
      if (old === undefined) return fail(`the target ${target} is not a branch of the clone of ${w.key}`);
      if (old === spec) return { kind: 'merged', head: spec, ...this.#requestFf(w, target, spec) };   // a re-run, or a crash before the request
      if (await isAncestor(env, spec, old)) return contained(task, w, old);
      if (!await isAncestor(env, old, spec)) return this.#takeIn(task, w, old, fail);
      // The head QA ran on: a take-in whose event a restart lost moved the spec head past it (review 2026-11-15).
      const landed = this.#landedHead(w.root);
      if (landed !== undefined && landed !== spec) return { kind: 'stale-land', landed, head: spec };
      await this.#recordLanding(w.root, env, old);
      try {
        await git(env, ['update-ref', '-m', `fleetd: merge ${rec.branch} into ${target}`, targetRef, spec, old]);
      } catch (e) {
        // The old-value guard: the target moved since the check. Read it again.
        log('info', 'merge: the target moved before the update-ref', { task: task.id, root: w.root, target, error: errText(e) });
        continue;
      }
      return { kind: 'merged', head: spec, ...this.#requestFf(w, target, spec) };
    }
    return fail(`the target ${target} kept moving during ${ROUNDS} rounds of the ancestor check`);
  }

  /** The root pipeline's project, accounts and merge.json, or why the merge cannot start. */
  #where(task: TaskRow): Where | string {
    const root = task.root;
    const key = this.#d.store.tasks.get(root)?.project ?? null;
    if (key === null) return `the spec ${root} has no project`;
    const pipeline = this.#d.store.pipelines.get(root);
    if (pipeline === undefined) return `task ${root} has no pipeline`;
    const project = this.#d.config().projects.get(key);
    if (project === undefined) return `project ${key} is not configured`;
    if (project.merge === undefined) return `project ${key} has no merge.json`;
    return {
      root, key, account: project.account, pipelineAccount: pipeline.account, merge: project.merge,
      ...(project.checkout !== undefined ? { checkout: project.checkout } : {}),
    };
  }

  /**
   * 10b: the evidence diff's base moves to the target the spec already holds (a take-in, or just before landing,
   * however the target got in). Evidence only: a failure is logged and the merge goes on.
   */
  async #recordLanding(root: TaskId, env: GitEnv, commit: string | (() => Promise<string | undefined>)): Promise<void> {
    try {
      const at = typeof commit === 'string' ? commit : await commit();
      if (at !== undefined) await recordBase(env, root, at);
    } catch (e) {
      log('warn', 'merge: the evidence base was not recorded', { root, error: errText(e) });
    }
  }

  /** One ff request for the checkout (none without one), reused when this root, target and head have one. */
  #requestFf(w: Where, target: string, head: string): { ff?: number } {
    if (w.checkout === undefined) return {};
    const had = this.#ff.ffFor(w.root, target, head);
    if (had !== undefined) return { ff: had.id };
    return { ff: this.#d.wakes.requestFf({ account: w.pipelineAccount, project: w.key, root: w.root, target, head, checkout: w.checkout }) };
  }

  /** The head the root's latest done land gave QA (its `qa-runs[]` items' head), or undefined when none is recorded. */
  #landedHead(root: TaskId): string | undefined {
    const holder = latestDoneDeclaring(this.#d.store, root, 'qa-runs[]');
    const items = holder === undefined ? undefined : this.#d.artifacts.readArtifact(holder, 'qa-runs[]');
    const first = Array.isArray(items) ? (items[0] as { input?: { head?: unknown } } | undefined) : undefined;
    return typeof first?.input?.head === 'string' ? first.input.head : undefined;
  }

  /** After a pr merge: the checkout's ff request to the forge's target, once the clone holds it (a merge commit or a squash). */
  #ffAfter(w: Where, s: SyncOutcome): { ff?: number } {
    return s.kind === 'same' || s.kind === 'moved' ? this.#requestFf(w, w.merge.target, s.head) : {};
  }

  /** The moved target merged into the spec branch in the spec worktree, under the spec root's mutex. */
  #takeIn(task: TaskRow, w: Where, target: string, fail: (t: string) => MergeOutcome): Promise<MergeOutcome> {
    return this.#d.runner.exclusive(w.root, async (): Promise<MergeOutcome> => {
      const env = this.#d.worktrees.envFor(w.root);
      const inProgress = (): boolean => fs.existsSync(path.join(env.gitDir, 'MERGE_HEAD'));
      if (inProgress()) await git(env, ['merge', '--abort']);   // a take-in or integrate cut short
      const msg = `fleetd: take ${w.merge.target} (${target}) into fleet/spec/${w.root}`;
      const r = await git(env, ['merge', '--no-ff', '--no-edit', '-m', msg, target], { okCodes: [0, 1] });
      if (r.code === 0) {
        const head = (await git(env, ['rev-parse', '--verify', 'HEAD^{commit}'])).stdout.trim();
        await this.#recordLanding(w.root, env, target);   // only now: an abandoned take-in leaves the base in the head
        log('info', 'merge: took the moved target in; QA again', { task: task.id, root: w.root, target, head });
        return { kind: 'target-taken', head };
      }
      const u = await git(env, ['diff', '--name-only', '--diff-filter=U', '-z']);
      const files = u.stdout.split('\0').filter((f) => f !== '').sort();
      if (inProgress()) await git(env, ['merge', '--abort']);
      if (files.length === 0) return fail(`git merge of ${target} into the spec branch failed with no conflicted file:\n${r.stdout}`);
      log('info', 'merge: the moved target conflicts with the spec branch', { task: task.id, root: w.root, target, files });
      return { kind: 'target-conflict', files };
    });
  }

  async #pr(task: TaskRow, w: Where, branch: string, env: GitEnv, fail: (t: string) => MergeOutcome): Promise<MergeOutcome> {
    const p = this.#d.paths;
    const got = githubToken(p, w.account, w.key);
    if ('why' in got) {
      const text = `project ${w.key} merges by pr with the ${w.account} account's GitHub token, but ${got.why}`;
      this.#d.issues.raiseIssue({ account: engineerOf(this.#d.config()), kind: 'github-token', root: w.root, title: `merge of spec ${w.root} cannot run`, text });
      return fail(text);
    }
    const token = got.token;
    const spec = await commitOf(env, `refs/heads/${branch}`);
    if (spec === undefined) return fail(`the spec branch ${branch} is not in the clone of ${w.key}`);
    const repo = repoOf(w.key);
    const v = await gh(p, ['pr', 'view', branch, '--repo', repo, '--json', 'number,state,url,headRefOid,isCrossRepository'], token);
    if (v.code !== 0) return fail(`gh pr view ${branch} exited ${v.code}: ${v.stderr}`);
    let pr: { number?: unknown; state?: unknown; headRefOid?: unknown; isCrossRepository?: unknown };
    try {
      pr = JSON.parse(v.stdout) as typeof pr;
    } catch {
      return fail(`gh pr view printed no JSON: ${v.stdout.slice(0, 200)}`);
    }
    if (pr.isCrossRepository === true) return fail(`the PR gh found for ${branch} is from a fork, not fleetd's`);
    const at = typeof pr.headRefOid === 'string' ? pr.headRefOid : 'no head';
    if (pr.state === 'MERGED') {
      // Merged on the forge: the approval, but only of the head QA passed.
      if (at === spec) {
        await this.#recordLanding(w.root, env, async () => {
          const clone = await commitOf(env, `refs/heads/${w.merge.target}`);
          return clone !== undefined && clone !== spec && await isAncestor(env, clone, spec) ? clone : undefined;
        });
        return { kind: 'merged', head: spec, ...this.#ffAfter(w, await syncAndReport(this.#d, w.key, w.root)) };
      }
      return fail(`the PR for ${branch} was merged on the forge at ${at}, but the spec head is ${spec}: what was merged is not what QA passed`);
    }
    if (pr.state !== 'OPEN') return fail(`the PR for ${branch} is ${String(pr.state)}, not open`);
    if (!Number.isSafeInteger(pr.number)) return fail(`gh pr view gave no PR number for ${branch}`);
    // The forge's target first, so a move there is taken in and QA'd, not merged unseen. Not best-effort here: an
    // unread forge retries, a divergence needs a person (review 2026-11-15).
    const synced = await syncAndReport(this.#d, w.key, w.root);
    if (synced.kind === 'failed') return { kind: 'retry', why: `the forge's target could not be read: ${synced.why}` };
    if (synced.kind === 'diverged') return fail(`the fleet's target (${synced.clone}) and GitHub's (${synced.forge}) have diverged; an engineer issue names both`);
    const targetRef = `refs/heads/${w.merge.target}`;
    const old = await commitOf(env, targetRef);
    if (old === undefined) return fail(`the target ${w.merge.target} is not a branch of the clone of ${w.key}`);
    if (old === spec || await isAncestor(env, spec, old)) return contained(task, w, old);
    if (!await isAncestor(env, old, spec)) return this.#takeIn(task, w, old, fail);
    if (at !== spec) {
      // Behind the spec head (a take-in whose event a restart lost): land and QA again; anything else is no PR of ours.
      // 128: a head the clone lacks (pushed to the PR by someone else) is not ours either.
      const behind = /^[0-9a-f]{40,64}$/.test(at)
        && (await git(env, ['merge-base', '--is-ancestor', at, spec], { okCodes: [0, 1, 128] })).code === 0;
      if (behind) return { kind: 'stale-land', landed: at, head: spec };
      return fail(`the PR for ${branch} is at ${at}, not at the spec head ${spec}: land again before merging`);
    }
    // The forge's target still where the fetch found it: gh pr merge has no base guard, so this narrows the window.
    if (synced.kind !== 'skipped') {
      const b = await gh(p, ['pr', 'view', String(pr.number), '--repo', repo, '--json', 'baseRefOid'], token);
      let base: unknown;
      try { base = (JSON.parse(b.stdout) as { baseRefOid?: unknown }).baseRefOid; } catch { base = undefined; }
      if (b.code !== 0 || base !== synced.forge) {
        return { kind: 'retry', why: `the forge's target is ${String(base)}, not ${synced.forge} as fetched (or gh pr view failed: ${b.code})` };
      }
    }
    await this.#recordLanding(w.root, env, old);
    const m = await gh(p, ['pr', 'merge', String(pr.number), '--repo', repo, '--merge', '--match-head-commit', spec], token);
    if (m.code !== 0) return fail(`gh pr merge ${String(pr.number)} exited ${m.code}: ${m.stderr}`);
    return { kind: 'merged', head: spec, ...this.#ffAfter(w, await syncAndReport(this.#d, w.key, w.root)) };
  }

  /** The merge-approval tasks whose PR is merged on the forge, answered with user-check accept. */
  async pollForge(): Promise<TaskId[]> {
    if (this.#polling) return [];
    this.#polling = true;
    try {
      const cfg = this.#d.config();
      const out: TaskId[] = [];
      for (const t of this.#d.store.tasks.inState('needs-approval')) {
        if (t.performer?.kind !== 'user') continue;
        const pipeline = this.#d.store.pipelines.get(t.root);
        if (pipeline === undefined || pipeline.state !== 'open') continue;
        const nodes = (pipeline.template_def as { nodes?: unknown } | null)?.nodes;
        const def = Array.isArray(nodes) ? (nodes as { id?: unknown; approval?: unknown }[]).find((n) => n?.id === t.node) : undefined;
        if (def?.approval !== 'merge') continue;
        const key = this.#d.store.tasks.get(t.root)?.project ?? null;
        const project = key === null ? undefined : cfg.projects.get(key);
        if (key === null || project?.merge?.land !== 'pr') continue;
        const got = githubToken(this.#d.paths, project.account, key);
        if ('why' in got) {
          log('warn', 'merge: no GitHub token to poll the forge', { task: t.id, project: key, account: project.account, why: got.why });
          continue;
        }
        const token = got.token;
        const spec = await commitOf(cloneOf(this.#d.paths, key).env, `refs/heads/fleet/spec/${t.root}`);
        if (spec === undefined) continue;
        const r = await gh(this.#d.paths, ['pr', 'view', `fleet/spec/${t.root}`, '--repo', repoOf(key), '--json', 'number,state,headRefOid,isCrossRepository'], token);
        if (r.code !== 0) {
          log('debug', 'merge: forge poll failed', { task: t.id, code: r.code, stderr: r.stderr.slice(0, 500) });
          continue;
        }
        let pr: { state?: unknown; headRefOid?: unknown; isCrossRepository?: unknown };
        try {
          pr = JSON.parse(r.stdout) as typeof pr;
        } catch {
          continue;
        }
        if (pr.state !== 'MERGED' || pr.isCrossRepository === true) continue;
        // Only a merge of the head QA passed counts as the approval.
        if (pr.headRefOid !== spec) {
          log('info', 'merge: a PR merged on the forge at another head than the spec head is no approval', { task: t.id, pr: String(pr.headRefOid), spec });
          continue;
        }
        if (this.#d.store.tasks.get(t.id)?.state !== 'needs-approval') continue;
        await this.#d.events.handle({ kind: 'user-check', task: t.id, decision: 'accept', by: pipeline.account });
        out.push(t.id);
      }
      return out;
    } finally {
      this.#polling = false;
    }
  }

  start(): void {
    if (this.#timer !== undefined) return;
    this.#timer = this.#d.clock.setInterval(() => {
      void this.pollForge().catch((e: unknown) => log('warn', 'merge: forge poll failed', { error: errText(e) }));
    }, this.#d.intervalMs);
  }

  stop(): void {
    if (this.#timer !== undefined) this.#d.clock.clearInterval(this.#timer);
    this.#timer = undefined;
  }
}
