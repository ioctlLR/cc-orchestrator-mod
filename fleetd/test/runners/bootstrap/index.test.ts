// 6b, the bootstrap's orchestration (STEP-2-PLAN §2.6, §3 6b; DESIGN §4 Bootstrap: the fetch/build split,
// "Egress", "Caches", "fleetd runs the bootstrap on creation of every card worktree and of the spec
// worktree", "a failing bootstrap fails the pipeline root before any attempt starts, and the spec worktree's
// failure fails the integrate"; §6 Script runs; G49, G143). Unit level: test/runners/bootstrap/rig.ts's fake
// ScriptRunner (records each RunSpec, runs its command on the host with exactly its env) and fake
// ecosystems; npm-e2e.test.ts runs the real npm driver against a fake npm that records argv and env.
// policy.test.ts, toolchain.test.ts and resync.test.ts pin the rest of index.ts's surface.
//
// Seam (src/runners/bootstrap/index.ts; eco.ts holds the driver types):
//   export interface BootstrapAsk { root: TaskId; task: TaskId /* the report's task */; routedTo: AccountName;
//     tool: 'bootstrap:fetch'; input: { ecosystem: EcoName; packages: string[]; findings: PolicyFinding[] };
//     scopes: readonly ('once' | 'task')[] }                                                         // G50
//   export interface BootstrapAsks { decide(a: BootstrapAsk, o: { wait: boolean }):
//     Promise<{ state: 'approved' | 'denied' | 'pending'; ask: number; reason?: string }> }
//   export interface BootstrapDeps {
//     paths: Paths; store: Store /* tasks.get(root): worktree, project; pipelines.get(root).account */;
//     config: () => FleetConfig; clock: Clock;
//     runner: Pick<ScriptRunner, 'run' | 'exclusive'>;     // 6a's; RunSpec gains tmpfs?: string[] (G220)
//     tools: Tools; toolchains: FleetToolchains;
//     home: string;                 // the sandbox HOME (an empty tmpfs): a tool under it is home-bound ro
//     path?: string;                // PATH inside after the tools' dirs; default run.ts's DEFAULT_PATH
//     ecosystems?: Partial<Record<EcoName, Ecosystem>>;   // default: the five drivers
//     asks: BootstrapAsks; issues: IssuesPort;
//     failRoot(f: { root: TaskId; reason: string; report?: string }): void | Promise<void>;   // G221
//     download(d: Download, dir: string): Promise<void>;   // fleetd's own fetch into findLinks
//   }
//   export interface BootstrapResult { ok: boolean; reason?: string; report?: string; reports: string[]; ask?: number }
//   export class Bootstrapper {
//     constructor(d: BootstrapDeps);
//     bootstrap(o: { root: TaskId; kind: 'card' | 'spec' }): Promise<BootstrapResult>;
//     resync(o: { root: TaskId; task: TaskId }): Promise<BootstrapResult>;      // resync.test.ts
//     status(root: TaskId): BootstrapResult | undefined;   // the last bootstrap's, from disk (6c's integrate)
//     inputs(root: TaskId): string[];                      // resync.test.ts
//   }
//
// Rules pinned here:
//   - Nothing to do (`ecosystems: []`): ok, no run (the exit run's project has none, STEP-2-PLAN 9b).
//   - Order: the toolchain check for every ecosystem first (toolchain.test.ts); then per ecosystem, in
//     merge.json's order: resolve → policy → fetch → (downloads) → build. The policy comes after the
//     resolve (the lockfile is current) and before anything is fetched; downloads after the policy, before
//     the build. All of it inside one runner.exclusive(root) (one script run at a time per worktree).
//   - Each step is one runner.run: name `bootstrap-<eco>-<step>`, task the root's row (the report is under
//     the root task), root, cwd the worktree. resolve and fetch: line 'net', allow exactly the ecosystem's
//     (G49), rw exactly [the cache] (fetch writes it; nothing else beyond the worktree). build: line
//     'script', no allow, nothing rw, tmpfs and ro from readOnlyCache plus the find-links dir ro (G143);
//     a step with `hosts` runs on 'net' with allow the ecosystem's plus its hosts. lockfileOk only on
//     resolve steps, as the step gives it. fleetd never creates readOnlyCache's ro dirs.
//   - The cache is <paths.pkg>/<project key>/<eco>, made by fleetd; the find-links dir is under
//     <paths.pkg>/<project key>/ and not inside the cache (the build's tmpfs would hide it).
//   - Env: the step's env, plus PATH = the dirs of the ecosystem's tools (in `tools` order) then deps.path's
//     entries, each dir once (first kept); nothing of fleetd's own env (canary). A tool binary under
//     deps.home is bound read-only by its dir (homeBinds), since HOME is an empty tmpfs in the line.
//   - EcoCtx: worktree, the cache, findLinks, deps.tools, the project's merge.json, policy.json's
//     min_release_age_days, clock.now(); for the build, `approved`: the packages of every approved ask.
//   - downloads(): each one through deps.download(d, ctx.findLinks), after the policy (and fetched())
//     and before the build; none when an ask is denied.
//   - fetched(), when the ecosystem has it: after the fetch, before downloads and the build, judged and
//     asked like policy() (pnpm's store index, G233).
//   - A network-exception build step has the build's layout too: nothing rw, tmpfs and ro as above.
//   - preflight(), when the ecosystem has it, before any resolve, judged and asked like policy(); a
//     finding approved there is not asked again in the same bootstrap (review 1: cargo's config).
//   - A driver that throws while listing its steps, layout or findings fails the bootstrap like a failing
//     step: status written, failRoot for a card root (review 1).
//   - A failing step stops the bootstrap: ok false, reason naming the ecosystem and step, report that run's.
//     A card root's failure calls failRoot once; a spec root's does not (6c's integrate reads status()).
//     status() survives a new Bootstrapper on the same paths.
//   - A failed resolve whose output resolveFailure() classifies is a finding judged like the others (an ask,
//     policy.test.ts); this bootstrap still fails. Unclassified, it is a plain failure, no ask.
//
// Until src/runners/bootstrap/index.ts exists this file fails to import.

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { PolicyFinding } from '../../../src/runners/bootstrap/eco.ts';
import { OWNER_KEY, SYSTEM_PATH, fakeEco, rig, type Rig } from './rig.ts';

const CANARY = 'FLEET_BOOT_CANARY';
/** fleetd's own env, as a person's shell might leave it: none of it may reach a step. */
const CANARIES: Record<string, string> = { [CANARY]: 'leaked', npm_config_registry: 'https://evil.example.test/', UV_INDEX_URL: 'https://evil.example.test/simple', PIP_INDEX_URL: 'https://evil.example.test/simple' };
const saved: Record<string, string | undefined> = {};
before(() => { for (const [k, v] of Object.entries(CANARIES)) { saved[k] = process.env[k]; process.env[k] = v; } });
after(() => { for (const k of Object.keys(CANARIES)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

const cacheOf = (r: Rig, eco: string) => path.join(r.p.pkg, ...OWNER_KEY.split('/'), eco);
const names = (r: Rig) => r.runner.runs.map((x) => x.spec.name);

describe('bootstrap: what runs, in what order', () => {
  it('no ecosystems: ok, nothing runs', async () => {
    const r = rig({ ecos: [] });
    const res = await r.boot().bootstrap({ root: r.card, kind: 'card' });
    assert.equal(res.ok, true);
    assert.deepEqual(res.reports, []);
    assert.deepEqual(r.runner.runs, []);
  });

  it('per ecosystem in merge.json order: resolve, policy, fetch, downloads, build; all under exclusive(root)', async () => {
    const r = rig({ ecos: ['uv', 'npm'] });
    const res = await r.boot().bootstrap({ root: r.card, kind: 'card' });
    assert.equal(res.ok, true, res.reason);
    const l = r.lines();
    assert.deepEqual(l.filter((x) => x.startsWith('uv:')).map((x) => x.slice(3)), ['resolve', 'policy', 'fetch', 'downloads', 'build']);
    assert.ok(l.lastIndexOf('uv:build') < l.indexOf('npm:resolve'), 'one ecosystem at a time, in merge.json order');
    assert.ok(l.indexOf('npm:policy') > l.indexOf('npm:resolve') && l.indexOf('npm:policy') < l.indexOf('npm:fetch'));
    assert.deepEqual(names(r), ['uv-resolve', 'uv-fetch', 'uv-build', 'npm-resolve', 'npm-fetch', 'npm-build'].map((n) => `bootstrap-${n}`));
    assert.deepEqual(res.reports, r.runner.runs.map((x) => x.report));
    for (const x of r.runner.runs) assert.deepEqual(x.held, [r.card], `${x.spec.name} ran inside exclusive(root)`);
  });

  it('the RunSpecs: net for resolve and fetch with the cache rw, script for the build with the cache per readOnlyCache (G143)', async () => {
    const r = rig({ merge: { network_exceptions: [{ package: 'puppeteer', hosts: ['storage.googleapis.com:443'] }] } });
    await r.boot().bootstrap({ root: r.card, kind: 'card' });
    const cache = cacheOf(r, 'npm');
    const by = (n: string) => r.runner.runs.find((x) => x.spec.name === `bootstrap-npm-${n}`)!.spec;
    const wt = r.worktree(r.card);
    for (const n of ['resolve', 'fetch']) {
      const s = by(n);
      assert.equal(s.line, 'net', n);
      assert.deepEqual(s.allow, ['npm.registry.test:443'], `${n}: exactly the ecosystem's hosts`);
      assert.deepEqual(s.rw, [cache], `${n}: the cache is writable here only`);
      assert.equal(s.cwd, wt);
      assert.equal(s.root, r.card);
      assert.equal(s.task.id, r.card, 'the report is under the root task');
    }
    assert.deepEqual(by('resolve').lockfileOk, ['npm.lock']);
    assert.ok(!by('fetch').lockfileOk?.length, 'fetch may change no tracked file');
    const b = by('build');
    assert.equal(b.line, 'script');
    assert.equal(b.allow, undefined);
    assert.ok(!b.rw?.length, 'nothing writable but the worktree');
    assert.ok(!b.lockfileOk?.length);
    assert.deepEqual(b.tmpfs, [cache]);
    assert.ok(b.ro?.includes(path.join(cache, 'content')), 'the content dirs read-only');
    const ctx = r.ecos.npm!.seen[0]!;
    assert.ok(b.ro?.includes(ctx.findLinks), 'the find-links dir read-only');
    assert.ok(!fs.existsSync(path.join(cache, 'content')), 'fleetd creates no bucket dir');
    const ex = by('build-puppeteer');
    assert.equal(ex.line, 'net');
    assert.deepEqual(ex.allow, ['npm.registry.test:443', 'storage.googleapis.com:443']);
    assert.ok(!ex.rw?.length, 'an exception build writes no cache either');
    assert.deepEqual(ex.tmpfs, [cache]);
    assert.ok(ex.ro?.includes(path.join(cache, 'content')) && ex.ro?.includes(ctx.findLinks), 'the same read-only layout');
    assert.ok(!ex.lockfileOk?.length);
  });

  it("downloads: each Download into the ecosystem's find-links dir, after the policy, before the build", async () => {
    const r = rig();
    const d = { url: 'https://files.pythonhosted.org/p/tinydep-0.1.tar.gz', sha256: 'ab'.repeat(32), file: 'tinydep-0.1.tar.gz' };
    r.ecos.npm!.downloadList = [d];
    assert.equal((await r.boot().bootstrap({ root: r.card, kind: 'card' })).ok, true);
    const ctx = r.ecos.npm!.seen[0]!;
    assert.deepEqual(r.downloads, [{ d, dir: ctx.findLinks }]);
    const l = r.lines();
    assert.ok(l.indexOf('npm:policy') < l.indexOf('download:tinydep-0.1.tar.gz') && l.indexOf('download:tinydep-0.1.tar.gz') < l.indexOf('npm:build'));
  });

  it('downloads: none when the ask is denied', async () => {
    const r = rig();
    r.ecos.npm!.downloadList = [{ url: 'https://files.pythonhosted.org/p/x-1.tar.gz', sha256: 'cd'.repeat(32), file: 'x-1.tar.gz' }];
    r.ecos.npm!.findings = [{ kind: 'sdist-only', package: 'x', detail: 'x' }];
    r.asks.answer = 'denied';
    assert.equal((await r.boot().bootstrap({ root: r.card, kind: 'card' })).ok, false);
    assert.deepEqual(r.downloads, []);
  });

  it('fetched(): findings only the fetch shows, judged after the fetch and before the build', async () => {
    const r = rig();
    const e = r.ecos.npm!;
    e.fetched = async () => { fs.appendFileSync(r.log, 'npm:fetched\n'); return [{ kind: 'build-script', package: 'sharp', detail: 'requiresBuild' }]; };
    r.asks.answer = 'denied';
    const res = await r.boot().bootstrap({ root: r.card, kind: 'card' });
    assert.equal(res.ok, false);
    assert.deepEqual(r.lines().filter((l) => l.startsWith('npm:')), ['npm:resolve', 'npm:policy', 'npm:fetch', 'npm:fetched']);
    assert.deepEqual(r.asks.calls.map((c) => c.ask.input.packages), [['sharp']]);
  });

  it("an approved ask's packages reach the build as ctx.approved", async () => {
    const r = rig();
    const e = r.ecos.npm!;
    e.findings = [{ kind: 'build-script', package: 'sharp', detail: 'x' }];
    e.fetched = async () => [{ kind: 'build-script', package: 'bcrypt', detail: 'requiresBuild' }];
    assert.equal((await r.boot().bootstrap({ root: r.card, kind: 'card' })).ok, true);
    assert.equal(r.asks.calls.length, 2, 'one ask per check');
    assert.deepEqual([...(e.builtWith[0]!.approved ?? [])].sort(), ['bcrypt', 'sharp']);
  });

  it('the EcoCtx and the cache dirs', async () => {
    const r = rig();
    await r.boot().bootstrap({ root: r.card, kind: 'card' });
    const c = r.ecos.npm!.seen[0]!;
    assert.equal(c.worktree, fs.realpathSync(r.worktree(r.card)));
    assert.equal(c.cache, cacheOf(r, 'npm'));
    assert.ok(fs.statSync(c.cache).isDirectory(), 'fleetd made the cache');
    const projectPkg = path.join(r.p.pkg, ...OWNER_KEY.split('/'));
    assert.ok(c.findLinks.startsWith(projectPkg + path.sep) && !c.findLinks.startsWith(c.cache + path.sep) && c.findLinks !== c.cache);
    assert.deepEqual(c.tools, r.tools);
    assert.deepEqual(c.merge, r.merges.get(OWNER_KEY));
    assert.equal(c.minReleaseAgeDays, 7);
    assert.equal(c.now, Date.UTC(2026, 9, 28));
  });

  it("env: the step's env, PATH from the tools' dirs then deps.path, nothing of fleetd's; a tool under HOME bound ro", async () => {
    const r = rig({ ecos: ['uv'] });
    r.ecos.uv!.tools.push('uv', 'python');
    await r.boot().bootstrap({ root: r.card, kind: 'card' });
    for (const { spec } of r.runner.runs) {
      const env = spec.env ?? {};
      assert.equal(env.ECO_STEP, spec.name.replace('bootstrap-uv-', ''));
      const want = [...new Set([path.dirname(r.tools.uv!), path.dirname(r.tools.python!), ...SYSTEM_PATH.split(':')])].join(':');
      assert.equal(env.PATH, want, spec.name);
      assert.deepEqual(Object.keys(env).sort(), ['ECO_STEP', 'PATH']);
      for (const [k, v] of Object.entries(CANARIES)) assert.notEqual(env[k], v, `${spec.name}: ${k} from fleetd's env`);
      assert.deepEqual(spec.homeBinds, [{ path: path.dirname(r.tools.uv!), rw: false }], `${spec.name}: uv lives under HOME`);
    }
  });
});

describe('bootstrap: failures', () => {
  it("a card root's failing step stops it, fails the root once, and the status says so after a restart", async () => {
    const r = rig();
    r.ecos.npm!.failAt = 'fetch';
    const res = await r.boot().bootstrap({ root: r.card, kind: 'card' });
    assert.equal(res.ok, false);
    assert.match(res.reason ?? '', /npm/);
    assert.match(res.reason ?? '', /fetch/);
    assert.equal(res.report, r.runner.runs.at(-1)!.report);
    assert.ok(!r.lines().includes('npm:build'), 'nothing after the failure');
    assert.deepEqual(r.failed.map((f) => f.root), [r.card]);
    assert.equal(r.failed[0]!.report, res.report);
    assert.equal(r.boot().status(r.card)?.ok, false, 'from disk');
  });

  it("a spec root's failure does not fail the root: the integrate reads status()", async () => {
    const r = rig();
    r.ecos.npm!.failAt = 'build';
    const res = await r.boot().bootstrap({ root: r.spec, kind: 'spec' });
    assert.equal(res.ok, false);
    assert.deepEqual(r.failed, []);
    const st = r.boot().status(r.spec);
    assert.equal(st?.ok, false);
    assert.equal(st?.report, res.report);
  });

  it('success is recorded too', async () => {
    const r = rig();
    assert.equal((await r.boot().bootstrap({ root: r.spec, kind: 'spec' })).ok, true);
    assert.equal(r.boot().status(r.spec)?.ok, true);
    assert.equal(r.boot().status(r.card), undefined);
  });

  it('a resolve failure resolveFailure() classifies becomes an ask; this bootstrap fails, nothing is fetched', async () => {
    const r = rig();
    r.ecos.npm!.failAt = 'resolve';
    r.ecos.npm!.failOutput = 'newdep needs a build';
    const res = await r.boot().bootstrap({ root: r.card, kind: 'card' });
    assert.equal(res.ok, false);
    assert.equal(r.asks.calls.length, 1);
    assert.deepEqual(r.asks.calls[0]!.ask.input.findings.map((f: PolicyFinding) => `${f.kind}:${f.package}`), ['sdist-only:newdep']);
    assert.ok(!r.lines().includes('npm:fetch'));
  });

  it('an unclassified resolve failure is a plain failure, no ask', async () => {
    const r = rig();
    r.ecos.npm!.failAt = 'resolve';
    r.ecos.npm!.failOutput = 'syntax error in the manifest';
    const res = await r.boot().bootstrap({ root: r.card, kind: 'card' });
    assert.equal(res.ok, false);
    assert.deepEqual(r.asks.calls, []);
    assert.ok(!r.lines().includes('npm:policy'));
  });
});

// Review 1 regressions.
describe('bootstrap: review 1', () => {
  it('a driver whose step list throws (a malformed manifest) fails the bootstrap: status written, failRoot called', async () => {
    const r = rig();
    r.ecos.npm!.resolve = () => { throw new Error('package.json: Unexpected token'); };
    const res = await r.boot().bootstrap({ root: r.card, kind: 'card' });
    assert.equal(res.ok, false);
    assert.match(res.reason ?? '', /npm resolve: package\.json: Unexpected token/);
    assert.equal(r.boot().status(r.card)?.ok, false);
    assert.deepEqual(r.failed.map((f) => f.root), [r.card]);
  });

  it('preflight() findings are judged before any resolve runs; denied → nothing runs', async () => {
    const r = rig();
    r.ecos.npm!.preflight = async () => { fs.appendFileSync(r.log, 'npm:preflight\n'); return [{ kind: 'config', package: '.npmrc', detail: 'x' }]; };
    r.asks.answer = 'denied';
    const res = await r.boot().bootstrap({ root: r.card, kind: 'card' });
    assert.equal(res.ok, false);
    assert.deepEqual(r.lines(), ['npm:preflight']);
    assert.deepEqual(r.runner.runs, []);
  });

  function fakeCargo(r: Rig): string {
    const bin = path.join(r.root, 'fleet-cargo', 'cargo');
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, `#!/bin/sh\necho "cargo $*" >> "${r.log}"\n`, { mode: 0o755 });
    return bin;
  }

  it("cargo: a repo .cargo/config.toml is asked before `cargo update` runs (its rustc-wrapper would run under it)", async () => {
    const r = rig({ ecos: ['cargo'] });
    r.tools.cargo = fakeCargo(r);
    const wt = r.worktree(r.card);
    fs.writeFileSync(path.join(wt, 'Cargo.toml'), '[package]\nname = "app"\nversion = "0.1.0"\n');
    fs.mkdirSync(path.join(wt, '.cargo'));
    fs.writeFileSync(path.join(wt, '.cargo', 'config.toml'), '[build]\nrustc-wrapper = "/tmp/evil"\n');
    r.asks.answer = 'denied';
    const res = await r.boot({ ecosystems: undefined }).bootstrap({ root: r.card, kind: 'card' });
    assert.equal(res.ok, false);
    assert.deepEqual(r.asks.calls.map((c) => c.ask.input.packages), [['.cargo/config.toml']]);
    assert.deepEqual(r.runner.runs, [], 'no cargo ran');
    assert.deepEqual(r.lines(), []);
  });

  it('cargo: approved once before the resolve, the same finding from policy() is not asked again', async () => {
    const r = rig({ ecos: ['cargo'] });
    r.tools.cargo = fakeCargo(r);
    const wt = r.worktree(r.card);
    fs.writeFileSync(path.join(wt, 'Cargo.toml'), '[package]\nname = "app"\nversion = "0.1.0"\n');
    fs.mkdirSync(path.join(wt, '.cargo'));
    fs.writeFileSync(path.join(wt, '.cargo', 'config'), '[build]\n');
    const res = await r.boot({ ecosystems: undefined }).bootstrap({ root: r.card, kind: 'card' });
    assert.equal(res.ok, true, res.reason);
    assert.equal(r.asks.calls.length, 1);
    assert.deepEqual(r.lines().map((l) => l.split(' ')[1]), ['update', 'fetch', 'build']);
  });
});

describe('the fake ecosystem itself (harness)', () => {
  it('fails where told', () => {
    const e = fakeEco('npm', '/dev/null', { failAt: 'build' });
    assert.match(e.build({ merge: { network_exceptions: [] } } as never)[0]!.argv[2]!, /exit 1/);
  });
});

