// 6b, the bootstrap's policy check (STEP-2-PLAN §3 6b, §6 G50; DESIGN §4 Bootstrap "Policy comes from
// fleetd, never from the repo" (registry sources only, build scripts only for merge.json's list, "Anything
// outside the policy is a needs-human ask before the fetch; on the second person's projects the ask goes to
// the owner"), §3 Accounts). The drivers report raw findings (each <eco>.test.ts); policy.ts judges them and
// index.ts acts on the verdict. The release age is not judged here: it is each tool's own flag at the
// resolve (npm, pnpm, uv tests).
//
// Seam (src/runners/bootstrap/policy.ts; PolicyFinding is eco.ts's):
//   export const BOOTSTRAP_TOOL = 'bootstrap:fetch';
//   export const ASK_SCOPES: readonly ['once', 'task'];        // G50: no type grant for packages
//   export function judge(findings: PolicyFinding[], merge: MergeConfig): { refused: PolicyFinding[]; asks: PolicyFinding[] };
//   export function answerer(cfg: FleetConfig, account: AccountName): AccountName;
//
// Rules pinned here:
//   - judge: git, url, path, index, option → refused (no ask: `--allow-git=none` and the egress allowlist would stop
//     them anyway, and an approval cannot make them safe). build-script and sdist-only → dropped when the
//     package is in build_scripts or is a network_exceptions package, else an ask. config → an ask. Input
//     order kept; an exact duplicate (kind and package) once.
//   - answerer: the project's account when it is the engineer, else the engineer account (the owner), never
//     the second person; no engineer configured → throws.
//   - Bootstrapper: any refused finding fails the bootstrap before the fetch, naming each refused package,
//     and asks nothing (a refused one with asks beside it: still no ask). Asks only: one decide() per
//     ecosystem with { root, task: the root, routedTo: answerer(...), tool BOOTSTRAP_TOOL, input
//     { ecosystem, packages: the asks' packages sorted and unique, findings: the asks }, scopes ASK_SCOPES }
//     and wait true; approved → the fetch and build run; denied → fails before the fetch, the reason naming
//     the ask. A card root's policy failure calls failRoot like any other.
//
// Left open: the asks adapter over the store and the gate's ask path (G222: the gate has no ask without a
// held call), the reason's wording, what an approved ask records for the next resync.
//
// Until src/runners/bootstrap/{policy,index}.ts exist this file fails to import.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { FleetConfig } from '../../../src/config/types.ts';
import type { PolicyFinding } from '../../../src/runners/bootstrap/eco.ts';
import { ASK_SCOPES, BOOTSTRAP_TOOL, answerer, judge } from '../../../src/runners/bootstrap/policy.ts';
import { config, merge, rig } from './rig.ts';

const f = (kind: PolicyFinding['kind'], pkg: string): PolicyFinding => ({ kind, package: pkg, detail: `${kind} ${pkg}` });
const keys = (l: PolicyFinding[]) => l.map((x) => `${x.kind}:${x.package}`);

describe('judge', () => {
  const m = merge({ build_scripts: ['esbuild', 'tinydep'], network_exceptions: [{ package: 'puppeteer', hosts: ['storage.googleapis.com:443'] }] });
  const rows: { name: string; in: PolicyFinding[]; refused: string[]; asks: string[] }[] = [
    { name: 'nothing', in: [], refused: [], asks: [] },
    { name: 'git, url, path, index, option are refused', in: [f('git', 'a'), f('url', 'b'), f('path', 'c'), f('index', 'd'), f('option', '--no-binary :all:')], refused: ['git:a', 'url:b', 'path:c', 'index:d', 'option:--no-binary :all:'], asks: [] },
    { name: 'a listed build script drops out', in: [f('build-script', 'esbuild')], refused: [], asks: [] },
    { name: 'a listed sdist drops out', in: [f('sdist-only', 'tinydep')], refused: [], asks: [] },
    { name: 'a network exception drops out', in: [f('build-script', 'puppeteer')], refused: [], asks: [] },
    { name: 'an unlisted build script or sdist is an ask', in: [f('build-script', 'sharp'), f('sdist-only', 'docopt')], refused: [], asks: ['build-script:sharp', 'sdist-only:docopt'] },
    { name: 'a repo config file is an ask', in: [f('config', '.cargo/config.toml')], refused: [], asks: ['config:.cargo/config.toml'] },
    { name: 'listing does not excuse a git source', in: [f('git', 'esbuild')], refused: ['git:esbuild'], asks: [] },
    { name: 'duplicates once, order kept', in: [f('build-script', 'z'), f('git', 'a'), f('build-script', 'z'), f('build-script', 'b')], refused: ['git:a'], asks: ['build-script:z', 'build-script:b'] },
  ];
  for (const r of rows) {
    it(r.name, () => {
      const j = judge(r.in, m);
      assert.deepEqual(keys(j.refused), r.refused);
      assert.deepEqual(keys(j.asks), r.asks);
    });
  }
  it('names the tool and scopes (G50)', () => {
    assert.equal(BOOTSTRAP_TOOL, 'bootstrap:fetch');
    assert.deepEqual([...ASK_SCOPES], ['once', 'task']);
  });
});

describe('answerer (§3 Accounts)', () => {
  const cfg = config(new Map());
  it("the owner's project: the owner", () => assert.equal(answerer(cfg, 'owner'), 'owner'));
  it("the second person's project: the owner, not her", () => assert.equal(answerer(cfg, 'second'), 'owner'));
  it('the engineer by its flag, not its name', () => {
    const renamed = { accounts: new Map([['sam', { name: 'sam', engineer: undefined }], ['andrew', { name: 'andrew', engineer: true }]]) } as unknown as FleetConfig;
    assert.equal(answerer(renamed, 'sam'), 'andrew');
    assert.equal(answerer(renamed, 'andrew'), 'andrew');
  });
  it('no engineer: throws', () => {
    const none = { ...cfg, accounts: new Map([...cfg.accounts].map(([k, v]) => [k, { ...v, engineer: undefined }])) } as unknown as FleetConfig;
    assert.throws(() => answerer(none, 'second'), /engineer/);
  });
});

describe('the Bootstrapper acts on the verdict before the fetch', () => {
  it('a refused finding fails it before the fetch, names the package, asks nothing, fails a card root', async () => {
    const r = rig();
    r.ecos.npm!.findings = [f('git', 'forked'), f('build-script', 'sharp')];
    const res = await r.boot().bootstrap({ root: r.card, kind: 'card' });
    assert.equal(res.ok, false);
    assert.match(res.reason ?? '', /forked/);
    assert.deepEqual(r.asks.calls, []);
    assert.deepEqual(r.lines(), ['npm:resolve', 'npm:policy']);
    assert.deepEqual(r.failed.map((x) => x.root), [r.card]);
  });

  it('asks only: one ask, waited on; approved → fetch and build run', async () => {
    const r = rig();
    r.ecos.npm!.findings = [f('build-script', 'sharp'), f('build-script', 'bcrypt'), f('build-script', 'sharp'), f('build-script', 'esbuild')];
    r.merges.get('local/afward/app')!.build_scripts.push('esbuild');
    const res = await r.boot().bootstrap({ root: r.card, kind: 'card' });
    assert.equal(res.ok, true, res.reason);
    assert.equal(r.asks.calls.length, 1);
    const { ask, wait } = r.asks.calls[0]!;
    assert.equal(wait, true);
    assert.equal(ask.root, r.card);
    assert.equal(ask.task, r.card);
    assert.equal(ask.routedTo, 'owner');
    assert.equal(ask.tool, 'bootstrap:fetch');
    assert.deepEqual([...ask.scopes], ['once', 'task']);
    assert.equal(ask.input.ecosystem, 'npm');
    assert.deepEqual(ask.input.packages, ['bcrypt', 'sharp']);
    assert.deepEqual(keys(ask.input.findings), ['build-script:sharp', 'build-script:bcrypt']);
    assert.deepEqual(r.lines(), ['npm:resolve', 'npm:policy', 'npm:fetch', 'npm:downloads', 'npm:build']);
  });

  it('pending (G423) → stops before the fetch, pending and the ask in the result, the root not failed', async () => {
    const r = rig();
    r.ecos.npm!.findings = [f('build-script', 'sharp')];
    r.asks.answer = 'pending';
    const res = await r.boot().bootstrap({ root: r.card, kind: 'card' });
    assert.equal(res.ok, false);
    assert.equal(res.pending, true);
    assert.equal(res.ask, 42);
    assert.ok(!r.lines().includes('npm:fetch'));
    assert.deepEqual(r.failed, [], 'a person is asked: the launch is deferred, not escalated');
  });

  it('denied → fails before the fetch, the reason naming the ask', async () => {
    const r = rig();
    r.ecos.npm!.findings = [f('build-script', 'sharp')];
    r.asks.answer = 'denied';
    const res = await r.boot().bootstrap({ root: r.card, kind: 'card' });
    assert.equal(res.ok, false);
    assert.equal(res.ask, 42);
    assert.match(res.reason ?? '', /42|denied/);
    assert.ok(!r.lines().includes('npm:fetch'));
    assert.deepEqual(r.failed.map((x) => x.root), [r.card]);
  });

  it("on the second person's project the ask goes to the owner", async () => {
    const r = rig();
    r.ecos.npm!.findings = [f('build-script', 'sharp')];
    await r.boot().bootstrap({ root: r.secondCard, kind: 'card' });
    assert.equal(r.asks.calls[0]!.ask.routedTo, 'owner');
  });

  it('nothing outside the policy: no ask', async () => {
    const r = rig();
    r.ecos.npm!.findings = [];
    assert.equal((await r.boot().bootstrap({ root: r.card, kind: 'card' })).ok, true);
    assert.deepEqual(r.asks.calls, []);
  });
});
