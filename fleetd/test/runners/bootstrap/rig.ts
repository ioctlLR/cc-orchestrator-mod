// The rig for 6b's orchestration tests (index, policy, toolchain, resync): a fake ScriptRunner that records
// each RunSpec and runs its command on the host (cwd and env exactly as given, PATH and HOME as 6a's
// runner adds them), a fake Ecosystem whose steps are shell commands logging `<eco>:<step>`, a store with a
// card root and a spec root on two projects (the owner's and the second person's), and recording fakes for
// the asks, issues, failRoot and download ports. The seam it drives is pinned in index.test.ts's header.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { AccountName, ProjectKey, TaskId } from '../../../src/domain.ts';
import type { FleetConfig, MergeConfig } from '../../../src/config/types.ts';
import { paths, type Paths } from '../../../src/daemon/paths.ts';
import type { RunResult, RunSpec } from '../../../src/runners/run.ts';
import type { CacheLayout, Download, EcoCtx, EcoName, Ecosystem, FleetToolchains, PolicyFinding, Step, Tools } from '../../../src/runners/bootstrap/eco.ts';
import { Bootstrapper, type BootstrapAsk, type BootstrapDeps } from '../../../src/runners/bootstrap/index.ts';
import type { IssueSpec } from '../../../src/templates/ports.ts';
import type { Store } from '../../../src/store/store.ts';
import { memoryStore, seedPipeline } from '../../helpers/store.ts';
import { tmpDir } from '../../helpers/tmp.ts';

export const OWNER_KEY: ProjectKey = 'local/afward/app';
export const SECOND_KEY: ProjectKey = 'local/second/garden';
export const SYSTEM_PATH = '/usr/bin:/bin';

/** G143's seam (G220): RunSpec gains `tmpfs`, passed to LineSpec; typed here so `npm run check` passes today. */
export type RunSpecX = RunSpec & { tmpfs?: string[] };

export interface RunRec { spec: RunSpecX; held: TaskId[]; report: string }

export function merge(o: Partial<MergeConfig> = {}): MergeConfig {
  return { target: 'main', unit_test: 'true', ecosystems: ['npm'], inputs: [], build_scripts: [], network_exceptions: [], land: 'build', approval: 'report', ...o };
}

/** A fake ecosystem: each step `sh -c 'echo <eco>:<step> >> $LOG'`, failing where told. */
export interface FakeEco extends Ecosystem {
  tools: (keyof Tools)[];
  failAt?: string;            // a step name that exits 1 (its output: `failOutput`)
  failOutput?: string;
  findings: PolicyFinding[];
  downloadList: Download[];
  layout?: CacheLayout;
  seen: EcoCtx[];
  /** The ctx each build() was given (approved packages reach it). */
  builtWith: EcoCtx[];
}

export function fakeEco(name: EcoName, log: string, o: Partial<FakeEco> = {}): FakeEco {
  const step = (s: string, extra: Partial<Step> = {}): Step => ({
    name: s,
    argv: ['/bin/sh', '-c', `echo "${name}:${s}" >> "${log}"; ${eco.failAt === s ? `echo '${(eco.failOutput ?? 'failed').replace(/'/g, '')}'; exit 1` : 'true'}`],
    env: { ECO_STEP: s },
    ...extra,
  });
  const eco: FakeEco = {
    name, allow: [`${name}.registry.test:443`], inputs: [`${name}.manifest`, `${name}.lock`], lockfiles: [`${name}.lock`], tools: [],
    findings: [], downloadList: [], seen: [], builtWith: [],
    detect: () => true,
    resolve(c) { eco.seen.push(c); return [step('resolve', { lockfileOk: [`${name}.lock`] })]; },
    fetch() { return [step('fetch')]; },
    build(c) {
      eco.builtWith.push(c);
      const ex = c.merge.network_exceptions.map((e) => step(`build-${e.package}`, { hosts: e.hosts }));
      return [step('build'), ...ex];
    },
    readOnlyCache(c) { return eco.layout ?? { tmpfs: [c.cache], ro: [path.join(c.cache, 'content')] }; },
    async policy() { fs.appendFileSync(log, `${name}:policy\n`); return eco.findings; },
    async downloads() { fs.appendFileSync(log, `${name}:downloads\n`); return eco.downloadList; },
    resolveFailure(out) { return /needs a build/.test(out) ? { kind: 'sdist-only', package: 'newdep', detail: out } : null; },
    ...o,
  };
  return eco;
}

export class FakeRunner {
  readonly runs: RunRec[] = [];
  readonly exclusives: TaskId[] = [];
  readonly #held: TaskId[] = [];
  readonly #p: Paths;
  readonly #home: string;
  constructor(p: Paths, home: string) { this.#p = p; this.#home = home; }

  async exclusive<T>(root: TaskId, fn: () => Promise<T>): Promise<T> {
    this.exclusives.push(root);
    this.#held.push(root);
    try { return await fn(); } finally { this.#held.splice(this.#held.lastIndexOf(root), 1); }
  }

  async run(s: RunSpecX): Promise<RunResult> {
    const dir = path.join(this.#p.tasks, String(s.task.id), 'reports');
    fs.mkdirSync(dir, { recursive: true });
    const n = fs.readdirSync(dir).filter((f) => f.startsWith(`${s.name}-`)).length + 1;
    const report = path.join(dir, `${s.name}-${n}.log`);
    this.runs.push({ spec: structuredClone(s), held: [...this.#held], report });
    const r = spawnSync(s.command[0]!, s.command.slice(1), { cwd: s.cwd, env: { PATH: SYSTEM_PATH, HOME: this.#home, ...(s.env ?? {}) }, encoding: 'utf8' });
    fs.writeFileSync(report, `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? String(r.error) : ''}`);
    const code = r.status ?? -1;
    return { ok: code === 0, code, report, trackedChanges: [], ...(code === 0 ? {} : { reason: `${s.name}: exited ${code}` }) };
  }
}

export interface Rig {
  root: string; p: Paths; store: Store; home: string; log: string;
  card: TaskId; spec: TaskId; secondCard: TaskId; worktree(root: TaskId): string;
  runner: FakeRunner; ecos: Partial<Record<EcoName, FakeEco>>;
  merges: Map<ProjectKey, MergeConfig>;
  asks: { calls: { ask: BootstrapAsk; wait: boolean }[]; answer: 'approved' | 'denied' | 'pending' };
  issues: IssueSpec[]; failed: { root: TaskId; reason: string; report?: string }[]; downloads: { d: Download; dir: string }[];
  tools: Tools; toolchains: FleetToolchains;
  deps(o?: Partial<BootstrapDeps>): BootstrapDeps;
  boot(o?: Partial<BootstrapDeps>): Bootstrapper;
  lines(): string[];
}

export function config(merges: Map<ProjectKey, MergeConfig>): FleetConfig {
  const accounts = new Map<AccountName, unknown>([
    ['owner', { name: 'owner', names: ['Andrew'], wait_class: 'urgent', engineer: true }],
    ['second', { name: 'second', names: ['Sam'], wait_class: 'patient' }],
  ]);
  const projects = new Map<ProjectKey, unknown>([
    [OWNER_KEY, { key: OWNER_KEY, account: 'owner', merge: merges.get(OWNER_KEY) }],
    [SECOND_KEY, { key: SECOND_KEY, account: 'second', merge: merges.get(SECOND_KEY) }],
  ]);
  return { accounts, projects, policy: { min_release_age_days: 7 } } as unknown as FleetConfig;
}

export function rig(o: { ecos?: EcoName[]; merge?: Partial<MergeConfig> } = {}): Rig {
  const root = fs.realpathSync(tmpDir('fleetd-boot-'));
  const p = paths({ stateDir: path.join(root, 'state'), configDir: path.join(root, 'config'), socket: path.join(root, 'run', 'fleetd.sock') });
  const store = memoryStore();
  const home = path.join(root, 'home');
  const log = path.join(root, 'steps.log');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(log, '');
  const names = o.ecos ?? ['npm'];
  const ecos: Partial<Record<EcoName, FakeEco>> = {};
  for (const n of names) ecos[n] = fakeEco(n, log);
  const merges = new Map<ProjectKey, MergeConfig>([
    [OWNER_KEY, merge({ ecosystems: names, ...o.merge })],
    [SECOND_KEY, merge({ ecosystems: names, ...o.merge })],
  ]);
  const seed = (key: ProjectKey, account: AccountName, template: string): TaskId => {
    const id = seedPipeline(store, { template, project: key, account });
    const wt = path.join(p.worktrees, ...key.split('/'), String(id));
    fs.mkdirSync(wt, { recursive: true });
    store.tasks.update(id, { worktree: wt, branch: `fleet/${id}`, git_dir: path.join(root, 'gitdirs', String(id)) });
    return id;
  };
  const card = seed(OWNER_KEY, 'owner', 'software');
  const spec = seed(OWNER_KEY, 'owner', 'spec');
  const secondCard = seed(SECOND_KEY, 'second', 'software');
  const runner = new FakeRunner(p, home);
  const r: Rig = {
    root, p, store, home, log, card, spec, secondCard, runner, ecos, merges,
    worktree: (id) => store.tasks.get(id)!.worktree!,
    asks: { calls: [], answer: 'approved' }, issues: [], failed: [], downloads: [],
    tools: { node: '/opt/fleet/node/bin/node', npm: '/opt/fleet/npm/bin/npm', uv: path.join(home, '.local', 'bin', 'uv'), python: '/usr/bin/python3' },
    toolchains: { node: ['22.22.1'], python: ['3.14.4'], rust: [], managers: { npm: '11.21.1' } },
    deps: (d = {}) => ({
      paths: p, store, config: () => config(merges), clock: { now: () => Date.UTC(2026, 9, 28) } as BootstrapDeps['clock'],
      runner, tools: r.tools, toolchains: r.toolchains, home, path: SYSTEM_PATH, ecosystems: ecos,
      asks: { decide: async (ask: BootstrapAsk, w: { wait: boolean }) => { r.asks.calls.push({ ask: structuredClone(ask), wait: w.wait }); return { state: r.asks.answer, ask: 41 + r.asks.calls.length }; } },
      issues: { raiseIssue: (i: IssueSpec) => { r.issues.push(i); } },
      failRoot: (f: { root: TaskId; reason: string; report?: string }) => { r.failed.push(f); },
      download: async (dl: Download, dir: string) => { r.downloads.push({ d: dl, dir }); fs.appendFileSync(log, `download:${dl.file}\n`); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, dl.file), 'x'); },
      ...d,
    }),
    boot: (d) => new Bootstrapper(r.deps(d)),
    lines: () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean),
  };
  return r;
}
