// land: the spec's `land` node, script:land (STEP-2-PLAN §3 6d; DESIGN §4 Land and QA, §2b "GitHub" and
// "Git through fleetd", §12 merge.json, accounts/<name>.github; G83, G130, G170–G172). The rules are pinned
// in the header of test/runners/land.test.ts; in short:
//
// - Project, account and merge.json are the root pipeline's, read from config() at the call.
// - build: merge.json's `build` through /bin/sh in the spec worktree, by 6a's runner on the script line (no
//   network). ok → `build-ref` { head, report } and a one-item `qa-runs[]` { kind: 'build', head } on the
//   land task (G83); red → ok false with the run's report and nothing for QA.
// - pr: the spec head read in the clone pushed to forge_remote as `<head>:refs/heads/<branch>` (so the
//   head QA gets is the head pushed), never forced; the token reaches git only through forge.ts's credential
//   helper and gh only as GH_TOKEN, and it is the project's account's token whichever account's pipeline
//   lands. Then the PR for the branch is created, or the open one edited (a fork's PR of the same head name
//   is never taken); never a second one, never merged here. qa-runs[] { kind: 'pr', number, url, branch,
//   head }.
// - Failures before anything runs (no merge.json, no build command, no forge_remote, no token file) are
//   ok false with an issue for the engineer; a refused push or a failed gh is ok false with a report.
// - run() delivers nothing: it returns the `script` event for the caller (8b) to deliver.
// - D-P10 (R4, 2026-11-08): pr also runs merge.json's `build` when it has one, before the push; a red build
//   stops the push. A Gradle project's build gets gradle.ts's offline environment. After a green build in either
//   mode, the files merge.json's `outputs` globs match become the land task's artifacts (kind `output`), each a
//   regular file inside the worktree and at most FILE_MAX_BYTES.
// - script:build (owner, 2026-11-08; the `build` template): buildOnly runs merge.json's `build` the same way on the
//   root's worktree (the target's head), whatever the land mode: no push, no PR, no qa-runs[]. Green → `build-ref`
//   and the outputs as artifacts; a project with no build command is refused with an issue. The root's bootstrap
//   runs first (a script node gets none from a launch); while its ask waits, the task goes back to queued (an
//   outage, no attempt used) and the scheduler holds it, as it holds agents (owner, 2026-11-08).
// - script:deploy (D-P15; the `deploy` template, after a person's approval): deployOnly needs merge.json's `deploy`
//   and the project's account's accounts/<a>.cloudflare (else refused with an issue, nothing run), then runs buildOnly
//   (offline, as above), then `deploy.command` on the net line in the same worktree with only `deploy.hosts`
//   reachable and `deploy.env` plus CLOUDFLARE_API_TOKEN set. The token reaches only that run's env.

import { isSetCommand } from '../cli/merge-starter.ts';
import type { FleetConfig, MergeConfig } from '../config/types.ts';
import type { Paths } from '../daemon/paths.ts';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AccountName, ProjectKey, TaskId } from '../domain.ts';
import { git } from '../git/run.ts';
import { waitingOnAsk, type Bootstrapper } from './bootstrap/index.ts';
import { readTokenFile, type TokenFileKind } from '../anthropic/token.ts';
import type { Worktrees } from '../git/worktrees.ts';
import type { Store } from '../store/store.ts';
import type { TaskRow } from '../store/tasks.ts';
import type { EngineEvent } from '../templates/engine.ts';
import type { Ports, SpawnItem } from '../templates/ports.ts';
import { log } from '../util/log.ts';
import { cloneOf, credentialArgs, engineerOf, errText, gh, githubToken, redact, repoOf, writeReport } from './forge.ts';
import { FILE_MAX_BYTES } from '../uplink/files.ts';
import type { Tools } from './bootstrap/eco.ts';
import { gradleSpec } from './bootstrap/gradle.ts';
import type { RunResult, ScriptRunner } from './run.ts';

export { githubTokenFile } from './forge.ts';

export type ScriptEvent = Extract<EngineEvent, { kind: 'script' }>;

export interface LandDeps {
  paths: Paths; store: Store; config: () => FleetConfig;
  worktrees: Pick<Worktrees, 'ensureSpec' | 'envFor'>;
  runner: Pick<ScriptRunner, 'run'>;
  artifacts: Pick<Ports, 'writeArtifact'>;
  issues: Pick<Ports, 'raiseIssue'>;
  /** The fleet's tools (Java and the Android SDK for a Gradle build). */
  tools?: Tools;
  /** script:build's bootstrap of the root's worktree (a script node gets none from a launch, wire.ts launchSpec). */
  bootstrap?: Pick<Bootstrapper, 'status' | 'bootstrap'>;
}

const CLOUDFLARE: TokenFileKind = { suffix: '.cloudflare', issue: 'cloudflare-file', what: 'the Cloudflare token file', command: 'cloudflare-token set', trim: true };

interface Where { root: TaskId; key: ProjectKey; account: AccountName; merge: MergeConfig; forge?: string }

/** The spec branch's head in the clone, or undefined. */
async function headOf(p: Paths, key: ProjectKey, branch: string): Promise<string | undefined> {
  const r = await git(cloneOf(p, key).env, ['rev-parse', '--verify', '-q', `refs/heads/${branch}^{commit}`], { okCodes: [0, 1] });
  const out = r.stdout.trim();
  return r.code === 0 && out !== '' ? out : undefined;
}

export class Land {
  readonly #d: LandDeps;

  constructor(d: LandDeps) {
    this.#d = d;
  }

  async run(task: TaskRow): Promise<ScriptEvent> {
    const where = this.#where(task);
    if (typeof where === 'string') return this.#refuse(task, 'land-config', where);
    return where.merge.land === 'build' ? this.#build(task, where) : this.#pr(task, where);
  }

  /** script:build: the project's build on the root's worktree, its outputs kept; never a push or a PR. */
  async buildOnly(task: TaskRow): Promise<ScriptEvent | { kind: 'outage'; task: TaskId; reason: string }> {
    const w = this.#where(task);
    if (typeof w === 'string') return this.#refuse(task, 'land-config', w);
    const cmd = w.merge.build;
    if (!isSetCommand(cmd)) {
      return this.#refuse(task, 'land-config', `project ${w.key} has no build command in its merge.json (or it is still the starter's placeholder), so there is nothing to build`);
    }
    const rec = await this.#d.worktrees.ensureSpec(w.root);
    const head = await headOf(this.#d.paths, w.key, rec.branch);
    if (head === undefined) throw new Error(`build: the branch ${rec.branch} is not in the clone of ${w.key}`);
    // DESIGN §4 Bootstrap, once per worktree: dependencies and the warmed Gradle the build runs offline against.
    const b = this.#d.bootstrap;
    if (b !== undefined) {
      const st = b.status(w.root)?.ok === true ? b.status(w.root)! : await b.bootstrap({ root: w.root, kind: 'spec' });
      // A pending ask (its own issue is raised) puts the task back, no attempt used; the scheduler holds it until answered.
      if (!st.ok && st.pending === true) return { kind: 'outage', task: task.id, reason: waitingOnAsk(st.ask) };
      if (!st.ok) {
        return this.#refuse(task, 'bootstrap',
          `the bootstrap of ${w.key} for the build failed: ${st.reason ?? 'no reason given'}${st.report !== undefined ? ` (report ${st.report})` : ''}`);
      }
    }
    const r = await this.#runBuild(task, w, cmd, rec.worktree);
    if (typeof r === 'string') return this.#refuse(task, 'land-config', r);
    if (!r.ok) return { kind: 'script', task: task.id, ok: false, report: r.report };
    this.#outputs(task, w, rec.worktree);
    this.#d.artifacts.writeArtifact(task, 'build-ref', { head, report: r.report });
    return { kind: 'script', task: task.id, ok: true, report: r.report };
  }

  /** script:deploy (D-P15): the offline build, then merge.json's deploy on the net line with only its hosts. */
  async deployOnly(task: TaskRow): Promise<ScriptEvent | { kind: 'outage'; task: TaskId; reason: string }> {
    const w = this.#where(task);
    if (typeof w === 'string') return this.#refuse(task, 'land-config', w);
    const dep = w.merge.deploy;
    if (dep === undefined) return this.#refuse(task, 'land-config', `project ${w.key} has no deploy in its merge.json, so there is nothing to deploy`);
    const file = `accounts/${w.account}.cloudflare`;
    let token: string | undefined;
    try {
      token = readTokenFile(this.#d.paths, w.account, {}, CLOUDFLARE);
    } catch (e) {
      return this.#refuse(task, 'cloudflare-token', `project ${w.key} deploys with ${file}, which is refused: ${errText(e)}`);
    }
    if (token === undefined) {
      return this.#refuse(task, 'cloudflare-token', `project ${w.key} deploys with ${file}, which is missing or empty (fleet cloudflare-token set ${w.account})`);
    }
    const built = await this.buildOnly(task);
    if (built.kind !== 'script' || !built.ok) return built;
    const rec = await this.#d.worktrees.ensureSpec(w.root);
    const r = await this.#d.runner.run({
      task, root: w.root, name: 'deploy', line: 'net', allow: [...dep.hosts], cwd: rec.worktree,
      command: ['/bin/sh', '-c', dep.command], env: { ...dep.env, CLOUDFLARE_API_TOKEN: token },
    });
    // The hosts the command was refused name what deploy.hosts lacks (or what it should not reach).
    if (r.refused !== undefined && r.refused.length > 0) log('warn', 'deploy: egress refused', { task: task.id, refused: r.refused });
    return { kind: 'script', task: task.id, ok: r.ok, report: r.report };
  }

  /** The root's project, account and merge.json, or why the land cannot start. */
  #where(task: TaskRow): Where | string {
    const root = task.root;
    const rootTask = this.#d.store.tasks.get(root);
    const key = rootTask?.project ?? null;
    if (key === null) return `the spec ${root} has no project to land in`;
    const project = this.#d.config().projects.get(key);
    if (project === undefined) return `project ${key} (spec ${root}) is not configured`;
    if (project.merge === undefined) return `project ${key} has no merge.json, so the spec ${root} has no land mode`;
    return { root, key, account: project.account, merge: project.merge, ...(project.forge_remote !== undefined ? { forge: project.forge_remote } : {}) };
  }

  /** ok false with an issue for the engineer; nothing has run. */
  #refuse(task: TaskRow, kind: string, text: string): ScriptEvent {
    log('warn', 'land: refused', { task: task.id, root: task.root, why: text });
    this.#d.issues.raiseIssue({ account: engineerOf(this.#d.config()), kind, root: task.root, title: `land of spec ${task.root} cannot run`, text });
    return { kind: 'script', task: task.id, ok: false };
  }

  async #build(task: TaskRow, w: Where): Promise<ScriptEvent> {
    const cmd = w.merge.build;
    if (!isSetCommand(cmd)) {
      return this.#refuse(task, 'land-config', `project ${w.key} lands by build, but its merge.json has no build command (or it is still the starter's placeholder)`);
    }
    const rec = await this.#d.worktrees.ensureSpec(w.root);
    const head = await headOf(this.#d.paths, w.key, rec.branch);
    if (head === undefined) throw new Error(`land: the spec branch ${rec.branch} is not in the clone of ${w.key}`);
    const r = await this.#runBuild(task, w, cmd, rec.worktree);
    if (typeof r === 'string') return this.#refuse(task, 'land-config', r);
    if (!r.ok) return { kind: 'script', task: task.id, ok: false, report: r.report };
    this.#outputs(task, w, rec.worktree);
    this.#d.artifacts.writeArtifact(task, 'build-ref', { head, report: r.report });
    const items: SpawnItem[] = [{ input: { kind: 'build', head } }];
    this.#d.artifacts.writeArtifact(task, 'qa-runs[]', items);
    return { kind: 'script', task: task.id, ok: true, report: r.report };
  }

  async #pr(task: TaskRow, w: Where): Promise<ScriptEvent> {
    const p = this.#d.paths;
    if (w.forge === undefined) {
      return this.#refuse(task, 'land-config', `project ${w.key} lands by pr, but it has no forge_remote to push to`);
    }
    const got = githubToken(p, w.account, w.key);
    if ('why' in got) {
      return this.#refuse(task, 'github-token', `project ${w.key} lands by pr with the ${w.account} account's GitHub token, but ${got.why}`);
    }
    const token = got.token;
    const rec = await this.#d.worktrees.ensureSpec(w.root);
    const branch = rec.branch;
    const head = await headOf(p, w.key, branch);
    if (head === undefined) throw new Error(`land: the spec branch ${branch} is not in the clone of ${w.key}`);
    const cmd = w.merge.build;
    if (isSetCommand(cmd)) {
      const b = await this.#runBuild(task, w, cmd, rec.worktree);
      if (typeof b === 'string') return this.#refuse(task, 'land-config', b);
      if (!b.ok) return { kind: 'script', task: task.id, ok: false, report: b.report };
      this.#outputs(task, w, rec.worktree);
    }
    const fail = (what: string, text: string): ScriptEvent => {
      const report = writeReport(p, task.id, 'land', redact(`land of spec ${w.root} (${w.key}, ${branch} at ${head}): ${what}\n${text}`, token));
      log('warn', 'land: failed', { task: task.id, root: w.root, what, report });
      return { kind: 'script', task: task.id, ok: false, report };
    };
    const ref = `refs/heads/${branch}`;
    try {
      await git(cloneOf(p, w.key).env, [...credentialArgs(p, w.account, undefined, w.key), 'push', '--porcelain', w.forge, `${head}:${ref}`]);
    } catch (e) {
      return fail('the push was refused', errText(e));
    }
    const repo = repoOf(w.key);
    const found = await this.#openPr(repo, branch, token);
    if (typeof found === 'string') return fail('the PR could not be looked up', found);
    const title = `fleet: spec ${w.root}`;
    const body = `Landed by fleetd from ${branch} at ${head}.`;
    let pr = found;
    if (pr !== undefined) {
      const r = await gh(p, ['pr', 'edit', String(pr.number), '--repo', repo, '--title', title, '--body', body], token);
      if (r.code !== 0) return fail(`gh pr edit ${pr.number} failed (exit ${r.code})`, r.stderr);
    } else {
      const r = await gh(p, ['pr', 'create', '--repo', repo, '--head', branch, '--base', w.merge.target, '--title', title, '--body', body], token);
      if (r.code !== 0) return fail(`gh pr create failed (exit ${r.code})`, r.stderr);
      const again = await this.#openPr(repo, branch, token);
      if (typeof again === 'string') return fail('the new PR could not be looked up', again);
      if (again === undefined) return fail('gh pr create succeeded but no open PR is found for the branch', r.stdout);
      pr = again;
    }
    const items: SpawnItem[] = [{ input: { kind: 'pr', number: pr.number, url: pr.url, branch, head } }];
    this.#d.artifacts.writeArtifact(task, 'qa-runs[]', items);
    return { kind: 'script', task: task.id, ok: true };
  }

  /** merge.json's build through /bin/sh in the spec worktree on the script line; a string when it cannot start. */
  async #runBuild(task: TaskRow, w: Where, cmd: string, worktree: string): Promise<RunResult | string> {
    let g: ReturnType<typeof gradleSpec>;
    try {
      g = gradleSpec({ paths: this.#d.paths, key: w.key, merge: w.merge, worktree, tools: this.#d.tools ?? {}, task: task.id });
    } catch (e) {
      return `project ${w.key}'s Gradle build cannot start: ${errText(e)}`;
    }
    try {
      return await this.#d.runner.run({
        task, root: w.root, name: 'build', line: 'script', cwd: worktree, command: ['/bin/sh', '-c', cmd],
        ...(g !== undefined ? { env: g.env, ro: g.ro, rw: g.rw } : {}),
      });
    } finally {
      g?.done();
    }
  }

  /** merge.json's outputs after a green build: each match copied into the task's dir as an `output` artifact. */
  #outputs(task: TaskRow, w: Where, worktree: string): void {
    const real = fs.realpathSync(worktree);
    const dir = path.join(this.#d.paths.tasks, String(task.id), 'outputs');
    for (const pattern of w.merge.outputs ?? []) {
      const found = fs.globSync(pattern, { cwd: real });
      if (found.length === 0) log('warn', 'land: an output matched nothing', { task: task.id, pattern });
      for (const rel of found) {
        const src = path.join(real, rel);
        try {
          const st = fs.lstatSync(src);
          if (!st.isFile() || !fs.realpathSync(src).startsWith(`${real}/`)) continue;   // no symlink out, no dir
          if (st.size > FILE_MAX_BYTES) { log('warn', 'land: an output is too big to keep', { task: task.id, rel, bytes: st.size }); continue; }
          fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
          const dest = path.join(dir, path.basename(rel));
          fs.copyFileSync(src, dest);
          const sha256 = crypto.createHash('sha256').update(fs.readFileSync(dest)).digest('hex');
          this.#d.store.artifacts.put({ task: task.id, name: path.basename(rel), path: dest, kind: 'output', bytes: st.size, sha256 });
        } catch (e) {
          log('warn', 'land: an output could not be kept', { task: task.id, rel, error: errText(e) });
        }
      }
    }
  }

  /** The open PR whose head is the branch, undefined when none, or gh's failure as text. */
  async #openPr(repo: string, branch: string, token: string): Promise<{ number: number; url: string } | undefined | string> {
    const r = await gh(this.#d.paths, ['pr', 'list', '--repo', repo, '--head', branch, '--state', 'open', '--json', 'number,url,headRefName,isCrossRepository'], token);
    if (r.code !== 0) return `gh pr list exited ${r.code}: ${r.stderr}`;
    let list: unknown;
    try {
      list = JSON.parse(r.stdout);
    } catch {
      return `gh pr list printed no JSON: ${r.stdout.slice(0, 200)}`;
    }
    if (!Array.isArray(list)) return 'gh pr list printed no list';
    // A fork's PR may carry the same head name (`--head` matches the name only): never fleetd's.
    const mine = list.filter((x): x is { number: number; url: string; headRefName: string } =>
      typeof x === 'object' && x !== null && Number.isSafeInteger((x as { number?: unknown }).number)
      && typeof (x as { url?: unknown }).url === 'string' && (x as { headRefName?: unknown }).headRefName === branch
      && (x as { isCrossRepository?: unknown }).isCrossRepository !== true);
    if (mine.length > 1) return `more than one open PR has the head ${branch}: ${mine.map((x) => x.number).join(', ')}`;
    return mine[0] === undefined ? undefined : { number: mine[0].number, url: mine[0].url };
  }
}
