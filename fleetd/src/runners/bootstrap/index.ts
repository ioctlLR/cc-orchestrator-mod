// The bootstrap's orchestration (STEP-2-PLAN §2.6, §3 6b; DESIGN §4 Bootstrap: the fetch/build split,
// "Egress", "Caches", "Policy comes from fleetd", "Toolchains", "Resync"; §6 Script runs; G49–G51, G143–G146).
// The rules are pinned in the headers of test/runners/bootstrap/{index,policy,toolchain,resync}.test.ts; in
// short:
//
// - The toolchain check for every listed ecosystem first; a refusal runs nothing and raises one issue for
//   the engineer account. Then, inside one runner.exclusive(root), per ecosystem in merge.json's order:
//   resolve (net line, the cache rw) → policy → fetch (net line, the cache rw) → fetched() → downloads →
//   build (script line: nothing rw, the cache as readOnlyCache with the find-links dir ro; a step with
//   `hosts` on the net line with those hosts added).
// - A step's env is the driver's plus PATH (the tools' dirs, then deps.path); nothing of fleetd's own env.
//   A tool under the sandbox HOME (an empty tmpfs) is bound read-only by its dir.
// - Findings are judged by policy.ts: a refused one fails the bootstrap; asks go through deps.asks, waited on
//   for a bootstrap and not for a resync (a held worker must not wait on a person with its lease).
// - A card root's failure calls failRoot once; a spec root's does not (6c's integrate reads status()). The
//   last bootstrap's result per root is kept on disk at <tasks>/<root>/bootstrap.json.

import fs from 'node:fs';
import path from 'node:path';
import type { AgentType, FleetConfig, MergeConfig } from '../../config/types.ts';
import type { Paths } from '../../daemon/paths.ts';
import { toolBinds } from '../../daemon/tools.ts';
import type { AccountName, TaskId } from '../../domain.ts';
import type { IssuesPort } from '../../ports/fleet-ports.ts';
import type { Store } from '../../store/store.ts';
import type { TaskRow } from '../../store/tasks.ts';
import type { Clock } from '../../util/clock.ts';
import { DEFAULT_PATH, type RunResult, type RunSpec, type ScriptRunner } from '../run.ts';
import { cargo } from './cargo.ts';
import type { CacheLayout, Download, EcoCtx, EcoName, Ecosystem, FleetToolchains, PolicyFinding, Step, Tools } from './eco.ts';
import { gradle } from './gradle.ts';
import { npm } from './npm.ts';
import { pip } from './pip.ts';
import { pnpm } from './pnpm.ts';
import { ASK_SCOPES, BOOTSTRAP_TOOL, answerer, judge } from './policy.ts';
import { checkToolchains } from './toolchain.ts';
import { uv } from './uv.ts';

export const ECOSYSTEMS: Readonly<Record<EcoName, Ecosystem>> = { npm, pnpm, cargo, uv, pip, gradle };

export interface BootstrapAsk {
  root: TaskId;
  /** The report's task. */
  task: TaskId;
  routedTo: AccountName;
  tool: typeof BOOTSTRAP_TOOL;
  input: { ecosystem: EcoName; packages: string[]; findings: PolicyFinding[] };
  scopes: readonly ('once' | 'task')[];
}

export interface BootstrapAsks {
  decide(a: BootstrapAsk, o: { wait: boolean }): Promise<{ state: 'approved' | 'denied' | 'pending'; ask: number; reason?: string }>;
}

export interface BootstrapDeps {
  paths: Paths;
  store: Store;
  config: () => FleetConfig;
  clock: Clock;
  runner: Pick<ScriptRunner, 'run' | 'exclusive'>;
  tools: Tools;
  toolchains: FleetToolchains;
  /** The sandbox HOME (an empty tmpfs): a tool under it is bound read-only by its dir. */
  home: string;
  /** PATH inside after the tools' dirs; default run.ts's DEFAULT_PATH. */
  path?: string;
  /** Default: every driver in ECOSYSTEMS. */
  ecosystems?: Partial<Record<EcoName, Ecosystem>>;
  asks: BootstrapAsks;
  issues: IssuesPort;
  failRoot(f: { root: TaskId; reason: string; report?: string }): void | Promise<void>;
  /** fleetd's own fetch of one file into the find-links dir, checking its hash. */
  download(d: Download, dir: string): Promise<void>;
}

/** pending: an ask waits on a person (G423); not a failure of the root, so no failRoot: the caller defers. */
export interface BootstrapResult { ok: boolean; reason?: string; report?: string; reports: string[]; ask?: number; pending?: true }

/** D-P14(3): the bootstrap is a dependency only of a type that runs the project's code (bash); a read-only type
 * (scout, scout-local, triage, the judges) launches on the bare worktree and never waits on a bootstrap ask. */
export const needsBootstrap = (type: Pick<AgentType, 'tools'>): boolean => type.tools.includes('bash') || type.tools.includes('Bash');

/** A launch deferred until a bootstrap ask is answered (G423): no attempt used; the scheduler skips the root meanwhile. */
/** The requeue reason while a bootstrap ask waits on a person (not an endpoint outage, though it requeues like one). */
export const waitingOnAsk = (ask?: number): string =>
  `waiting for a person to answer bootstrap ask${ask !== undefined ? ` ${ask}` : ''} (in the inbox)`;

export class BootstrapPending extends Error {
  readonly ask: number;
  constructor(root: TaskId, ask: number) {
    super(`the bootstrap of root ${root} waits for ask ${ask}`);
    this.ask = ask;
  }
}

interface Job {
  root: TaskId;
  task: TaskRow;
  /** A bootstrap waits on its asks; a resync does not. */
  wait: boolean;
  reports: string[];
}

/** A failure inside a job: what the result says. */
class Stop extends Error {
  readonly result: Omit<BootstrapResult, 'reports' | 'ok'>;
  constructor(result: Omit<BootstrapResult, 'reports' | 'ok'>) {
    super(result.reason);
    this.result = result;
  }
}

const STATUS_FILE = 'bootstrap.json';

/** What this job's approved asks allow: the build's packages, and every approved finding by kind and package. */
interface Approved { packages: string[]; findings: Set<string> }
const findingKey = (f: PolicyFinding) => `${f.kind}\0${f.package}`;

export class Bootstrapper {
  readonly #d: BootstrapDeps;

  constructor(d: BootstrapDeps) {
    this.#d = d;
  }

  /** On creation of a card or spec worktree. A card root's failure fails the root. */
  async bootstrap(o: { root: TaskId; kind: 'card' | 'spec' }): Promise<BootstrapResult> {
    const res = await this.#job({ root: o.root, task: o.root, wait: true });
    this.#record(o.root, res);
    if (!res.ok && o.kind === 'card' && res.pending !== true) {
      await this.#d.failRoot({ root: o.root, reason: res.reason ?? 'the bootstrap failed', ...(res.report !== undefined ? { report: res.report } : {}) });
    }
    return res;
  }

  /** After an input changed (resync.ts) or a merge touched one (6c): reports under `task`, asks not waited on. */
  resync(o: { root: TaskId; task: TaskId }): Promise<BootstrapResult> {
    return this.#job({ root: o.root, task: o.task, wait: false });
  }

  /** The last bootstrap's result for the root, from disk. */
  status(root: TaskId): BootstrapResult | undefined {
    try {
      return JSON.parse(fs.readFileSync(this.#statusFile(root), 'utf8')) as BootstrapResult;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  /** The repo-relative files whose change is a resync: merge.json's inputs, else the ecosystems' own. */
  inputs(root: TaskId): string[] {
    const merge = this.#merge(this.#rootRow(root)).merge;
    if (merge === undefined) return [];
    if (merge.inputs.length > 0) return [...merge.inputs];
    const all = this.#ecosystems();
    return [...new Set(merge.ecosystems.flatMap((n) => [...(all[n as EcoName]?.inputs ?? [])]))];
  }

  #statusFile(root: TaskId): string {
    return path.join(this.#d.paths.tasks, String(root), STATUS_FILE);
  }

  #record(root: TaskId, res: BootstrapResult): void {
    const file = this.#statusFile(root);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o750 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(res)}\n`, { mode: 0o640 });
    fs.renameSync(tmp, file);
  }

  #ecosystems(): Partial<Record<EcoName, Ecosystem>> {
    return this.#d.ecosystems ?? ECOSYSTEMS;
  }

  #rootRow(root: TaskId): TaskRow {
    const row = this.#d.store.tasks.get(root);
    if (row === undefined) throw new Error(`bootstrap: no task ${root}`);
    if (row.root !== row.id) throw new Error(`bootstrap: task ${root} is not a pipeline root`);
    return row;
  }

  #merge(row: TaskRow): { cfg: FleetConfig; merge: MergeConfig | undefined } {
    const cfg = this.#d.config();
    if (row.project === null) return { cfg, merge: undefined };
    const project = cfg.projects.get(row.project);
    if (project === undefined) throw new Error(`bootstrap: root ${row.id}'s project ${row.project} is not configured`);
    return { cfg, merge: project.merge };
  }

  async #job(o: { root: TaskId; task: TaskId; wait: boolean }): Promise<BootstrapResult> {
    const d = this.#d;
    const rootRow = this.#rootRow(o.root);
    const task = o.task === o.root ? rootRow : d.store.tasks.get(o.task);
    if (task === undefined) throw new Error(`bootstrap: no task ${o.task}`);
    if (task.root !== o.root) throw new Error(`bootstrap: task ${o.task} is not in root ${o.root}'s pipeline`);
    const { cfg, merge } = this.#merge(rootRow);
    const job: Job = { root: o.root, task, wait: o.wait, reports: [] };
    if (merge === undefined || merge.ecosystems.length === 0) return { ok: true, reports: [] };
    if (rootRow.worktree === null) throw new Error(`bootstrap: root ${o.root} has no worktree`);
    const worktree = fs.realpathSync(rootRow.worktree);
    const account = d.store.pipelines.get(o.root)?.account;
    if (account === undefined) throw new Error(`bootstrap: root ${o.root} has no pipeline`);

    const all = this.#ecosystems();
    const ecos: Ecosystem[] = [];
    for (const n of merge.ecosystems) {
      const e = all[n as EcoName];
      if (e === undefined) return { ok: false, reason: `merge.json names the ecosystem ${n}, which fleetd does not know`, reports: [] };
      ecos.push(e);
    }

    const refusals = checkToolchains({ worktree, ecosystems: ecos, tools: d.tools, fleet: d.toolchains });
    if (refusals.length > 0) {
      const list = refusals.map((r) => `${r.file} wants ${r.wants} (${r.why})`);
      d.issues.raiseIssue({
        account: answerer(cfg, account), kind: 'toolchain', root: o.root,
        title: `A toolchain the fleet lacks (${rootRow.project ?? `root ${o.root}`})`,
        text: `The bootstrap of root ${o.root} (${rootRow.project ?? 'no project'}) needs what the fleet does not have; install it in fleet's home:\n${list.map((l) => `- ${l}`).join('\n')}`,
      });
      return { ok: false, reason: `toolchain: ${list.join('; ')}`, reports: [] };
    }

    try {
      await d.runner.exclusive(o.root, async () => {
        for (const e of ecos) await this.#eco(job, e, cfg, merge, worktree, account, rootRow);
      });
    } catch (error) {
      if (error instanceof Stop) return { ok: false, ...error.result, reports: job.reports };
      throw error;
    }
    return { ok: true, reports: job.reports };
  }

  async #eco(job: Job, e: Ecosystem, cfg: FleetConfig, merge: MergeConfig, worktree: string, account: AccountName, rootRow: TaskRow): Promise<void> {
    const d = this.#d;
    const projectDir = path.join(d.paths.pkg, ...rootRow.project!.split('/'));
    const cache = path.join(projectDir, e.name);
    // Beside the cache, not inside it: the build's tmpfs at the cache root would hide it.
    const findLinks = path.join(projectDir, 'find-links', e.name);
    fs.mkdirSync(cache, { recursive: true, mode: 0o750 });
    fs.mkdirSync(findLinks, { recursive: true, mode: 0o750 });
    const ctx: EcoCtx = {
      worktree, cache, findLinks, tools: d.tools, merge,
      minReleaseAgeDays: cfg.policy.min_release_age_days, now: d.clock.now(),
    };
    const env = this.#envFor(e);
    const approved: Approved = { packages: [], findings: new Set() };
    const fail = (step: string, r: RunResult): never => {
      throw new Stop({ reason: `bootstrap ${e.name} ${step} failed: ${r.reason ?? `exited ${r.code}`}`, report: r.report });
    };

    const net = (s: Step, o: { lockfile: boolean }): Partial<RunSpec> => ({
      line: 'net', allow: [...e.allow, ...(s.hosts ?? [])], rw: [cache],
      ...(o.lockfile && s.lockfileOk !== undefined ? { lockfileOk: [...s.lockfileOk] } : {}),
    });

    // A driver's step lists parse repo files too: a throw there is this bootstrap's failure, not a fault.
    const steps = (what: string, fn: () => Step[]): Step[] => {
      try {
        return fn();
      } catch (error) {
        throw new Stop({ reason: `bootstrap ${e.name} ${what}: ${(error as Error).message}` });
      }
    };

    if (e.preflight !== undefined) {
      await this.#judge(job, e, cfg, merge, account, await this.#findings(e, 'preflight', () => e.preflight!(ctx)), approved);
    }

    for (const s of steps('resolve', () => e.resolve(ctx))) {
      const r = await this.#run(job, e, s, env, net(s, { lockfile: true }));
      if (r.ok) continue;
      const finding = e.resolveFailure?.(this.#output(r.report));
      if (finding !== null && finding !== undefined) {
        const extra = await this.#judge(job, e, cfg, merge, account, [finding], approved, { mustStop: true });
        throw new Stop({ reason: `bootstrap ${e.name} ${s.name} failed: ${finding.detail}${extra.reason ? `; ${extra.reason}` : ''}`, report: r.report, ...(extra.ask !== undefined ? { ask: extra.ask } : {}) });
      }
      fail(s.name, r);
    }

    await this.#judge(job, e, cfg, merge, account, await this.#findings(e, 'policy', () => e.policy(ctx)), approved);

    for (const s of steps('fetch', () => e.fetch(ctx))) {
      const r = await this.#run(job, e, s, env, s.offline === true ? { line: 'script' } : net(s, { lockfile: false }));
      if (!r.ok) fail(s.name, r);
    }

    if (e.fetched !== undefined) {
      await this.#judge(job, e, cfg, merge, account, await this.#findings(e, 'fetched', () => e.fetched!(ctx)), approved);
    }

    if (e.downloads !== undefined) {
      for (const dl of await this.#findings(e, 'downloads', () => e.downloads!(ctx))) {
        try {
          await d.download(dl, findLinks);
        } catch (error) {
          throw new Stop({ reason: `bootstrap ${e.name}: downloading ${dl.url} failed: ${(error as Error).message}` });
        }
      }
    }

    let layout: CacheLayout;
    try {
      layout = e.readOnlyCache(ctx);
    } catch (error) {
      throw new Stop({ reason: `bootstrap ${e.name} cache layout: ${(error as Error).message}` });
    }
    const ro = [...layout.ro, findLinks];
    for (const s of steps('build', () => e.build({ ...ctx, approved: [...approved.packages] }))) {
      const line: Partial<RunSpec> = s.hosts !== undefined && s.hosts.length > 0
        ? { line: 'net', allow: [...e.allow, ...s.hosts] }
        : { line: 'script' };
      const r = await this.#run(job, e, s, env, { ...line, tmpfs: [...layout.tmpfs], ro: [...ro] });
      if (!r.ok) fail(s.name, r);
    }
  }

  /** A driver's async check; a throw is the bootstrap's failure, naming the check. */
  async #findings<T>(e: Ecosystem, what: string, fn: () => Promise<T[]>): Promise<T[]> {
    try {
      return await fn();
    } catch (error) {
      throw new Stop({ reason: `bootstrap ${e.name} ${what}: ${(error as Error).message}` });
    }
  }

  /**
   * Judges findings: a refused one stops the job; asks go to the engineer (waited on for a bootstrap). An
   * approved ask's packages join `approved`; a denied or pending one stops the job. With mustStop (a resolve
   * that failed on a finding) nothing stops here: the caller fails the job with what this returns.
   */
  async #judge(job: Job, e: Ecosystem, cfg: FleetConfig, merge: MergeConfig, account: AccountName, findings: PolicyFinding[],
    approved: Approved, o: { mustStop?: boolean } = {}): Promise<{ reason?: string; ask?: number }> {
    // A finding approved earlier in this job (preflight, then policy) is not asked again.
    const { refused, asks } = judge(findings.filter((f) => !approved.findings.has(findingKey(f))), merge);
    if (refused.length > 0) {
      const reason = `the ${e.name} policy refuses ${refused.map((f) => `${f.package} (${f.kind}: ${f.detail})`).join(', ')}`;
      if (o.mustStop) return { reason };
      throw new Stop({ reason });
    }
    if (asks.length === 0) return {};
    const ask: BootstrapAsk = {
      root: job.root, task: job.task.id, routedTo: answerer(cfg, account), tool: BOOTSTRAP_TOOL,
      input: { ecosystem: e.name, packages: [...new Set(asks.map((f) => f.package))].sort(), findings: asks },
      scopes: ASK_SCOPES,
    };
    const a = await this.#d.asks.decide(ask, { wait: job.wait });
    if (a.state === 'approved') {
      for (const f of asks) {
        approved.findings.add(findingKey(f));
        // Only a build the person allowed reaches the build's list, never a config file's name.
        if ((f.kind === 'build-script' || f.kind === 'sdist-only') && !approved.packages.includes(f.package)) approved.packages.push(f.package);
      }
      return { ask: a.ask };
    }
    const reason = a.state === 'denied'
      ? `ask ${a.ask} (${e.name}: ${ask.input.packages.join(', ')}) was denied${a.reason ? `: ${a.reason}` : ''}`
      : `ask ${a.ask} (${e.name}: ${ask.input.packages.join(', ')}) waits for approval`;
    if (o.mustStop) return { reason, ask: a.ask };
    throw new Stop({ reason, ask: a.ask, ...(a.state === 'pending' ? { pending: true as const } : {}) });
  }

  async #run(job: Job, e: Ecosystem, s: Step, env: { path: string; homeBinds: { path: string; rw: boolean }[] }, line: Partial<RunSpec>): Promise<RunResult> {
    const spec = {
      task: job.task, root: job.root, name: `bootstrap-${e.name}-${s.name}`, cwd: this.#worktreeOf(job.root),
      command: [...s.argv], env: { ...s.env, PATH: env.path }, homeBinds: env.homeBinds.map((b) => ({ ...b })),
      ...line,
    } as RunSpec;
    const r = await this.#d.runner.run(spec);
    job.reports.push(r.report);
    return r;
  }

  #worktreeOf(root: TaskId): string {
    return fs.realpathSync(this.#rootRow(root).worktree!);
  }

  /** PATH: the ecosystem's tools' dirs in its order, then deps.path; its tools under HOME bound read-only by
   * tools.ts's toolBinds (G543), a refused bind this bootstrap's failure before any run (G564). */
  #envFor(e: Ecosystem): { path: string; homeBinds: { path: string; rw: boolean }[] } {
    const d = this.#d;
    const dirs: string[] = [];
    const own: Tools = {};
    for (const t of e.tools) {
      const bin = d.tools[t];
      if (bin === undefined) continue;
      if (t !== 'androidSdk') dirs.push(path.dirname(bin));   // a directory, not a binary
      own[t] = bin;
    }
    let homeBinds: { path: string; rw: boolean }[];
    try {
      homeBinds = toolBinds(d.home, own);
    } catch (error) {
      throw new Stop({ reason: `bootstrap ${e.name}: ${error instanceof Error ? error.message : String(error)}` });
    }
    const entries = [...dirs, ...(d.path ?? DEFAULT_PATH).split(':')].filter((x) => x !== '');
    return { path: [...new Set(entries)].join(':'), homeBinds };
  }

  #output(report: string): string {
    try {
      return fs.readFileSync(report, 'utf8');
    } catch {
      return '';
    }
  }
}
