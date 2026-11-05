// 6c: the pre-judge run, `script:test` (STEP-2-PLAN §3 6c; DESIGN §4 The software stack (pre-judge: check by
// `script:test`, `merge.json` `unit_test`; red sends back to `fix`, counting a review round), Outcomes and
// gates ("fleetd runs merge.json's unit_test once before judge-card ... A red pre-judge run never reaches the
// judge: by rule fleetd appends a fix node carrying the report"), Bootstrap "Script runs change no tracked
// file", §4a "The exchange dir holds one-off files only: ... a test report", §6 Sandboxes "Script runs" (no
// network), §12 merge.json; BUILD-STATUS G170–G173 (6a's ScriptRunner: ok:false is the run's own failure,
// a rejection an infrastructure fault; the tracked-content check on a dirty tree), G274 / dirs.test.ts D6
// (only a file under the sender's artifact dir is copied into a receiver's exchange dir)). Unit level with
// real git: a fleetd-shaped clone, 2b's GitWorktrees, a card worktree; the run goes through a recording
// stand-in for 6a's ScriptRunner, and once through the real ScriptRunner over fixture-6c.ts's fake bwrap
// (6a's own tests and runners.int.test.ts cover the sandbox).
//
// Seam (src/runners/test-run.ts):
//   export type ScriptEvent = Extract<EngineEvent, { kind: 'script' }>;   // as land.ts has it
//   export interface TestRunDeps {
//     paths: Paths; store: Store; config: () => FleetConfig;
//     worktrees: Pick<Worktrees, 'ensureCard' | 'envFor'>;
//     runner: Pick<ScriptRunner, 'run'>;                 // 6a
//     issues: Pick<Ports, 'raiseIssue'>;
//   }
//   export class TestRun {
//     constructor(d: TestRunDeps);
//     run(task: TaskRow): Promise<ScriptEvent>;   // the card's running pre-judge node; the event for the caller
//   }                                              // (8b) to deliver; run delivers nothing (land.ts's shape)
//
// Rules pinned here:
//   T1 One runner.run: task = the pre-judge task, root = the card root (its pipeline's root), line 'script'
//      with no allow (offline), cwd = the card worktree (ensureCard's record), the command merge.json's
//      `unit_test` through a shell (`/bin/sh -c <unit_test>`), no lockfileOk (a test run is not a resolve:
//      a rewritten lockfile is a tracked change, red). Project and merge.json are the card root's, read from
//      config() at the call. [§4 pre-judge; §6 Script runs; §4 Bootstrap "other than the lockfile a resolve
//      writes"]
//   T2 Green (RunResult ok) → { kind: 'script', task, ok: true } (a `report`, if given, is a file under the
//      task's dir; no conflict). [§4 Outcomes and gates]
//   T3 Red: a non-zero exit, or 6a's tracked-change failure (exit 0, trackedChanges) → { kind: 'script',
//      task, ok: false, report } with no conflict, where `report` is a regular file (no symlink) under
//      artifactDir(paths, task.id) (`<tasks>/<task>/artifacts/`), not 6a's reports/ log: the fixer receives
//      it through 7a's delivery, which copies only artifact-dir files (D6). It holds the run's output bytes,
//      and for a tracked-change failure it names each changed path (the run's own output is silent on it).
//      [plan §3 6c "the report in the artifact dir"; §4a; G173]
//   T4 A runner rejection (an infrastructure fault, G172) rejects run(): never ok:false, which would cost
//      the card a review round for fleetd's fault. [G172]
//   T5 Nothing is committed or moved: the card branch, the worktree's uncommitted edits (workers never
//      commit; pre-judge runs over them, G173) and its index stay; fleetd runs no commit-tree, update-ref,
//      reset, checkout or merge. [§4 Commits "fleetd commits at the two gates"]
//   T6 No merge.json, or an empty unit_test: runner.run is never called and one issue goes to the engineer
//      (the owner) naming merge.json's unit_test. [land.ts's refusal pattern; §3 Accounts]
//
// Left open: the report's name and any header fleetd writes above the output; whether an `artifacts` row
// is written for it; the run's report name in reports/; T6's event (ok:false would route to fix, a wasted
// round: see the G-items); a time limit other than 6a's default; env beyond 6a's (caches ro, TMPDIR).
//
// Until src/runners/test-run.ts exists this file fails to import.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { TestRun, type TestRunDeps } from '../../src/runners/test-run.ts';
import { ScriptRunner, type RunResult, type RunSpec } from '../../src/runners/run.ts';
import { artifactDir } from '../../src/ports/artifacts.ts';
import type { FleetConfig } from '../../src/config/types.ts';
import { engineerOf } from '../../src/runners/forge.ts';
import { KEY, SKIP, UNIT, edit, fixture, fleetGit, gitShim, headOf, seedCard, seedSpec, statusOf, wtGit, type Card, type Fx } from './fixture-6c.ts';

const g = gitShim();

interface Rig { tr: TestRun; specs: RunSpec[] }
/** A stand-in for 6a: records each RunSpec, writes `output` to a fresh reports/ file, answers with `result`. */
function rig(fx: Fx, o: { output?: string; result?: Partial<RunResult>; reject?: Error; config?: () => FleetConfig } = {}): Rig {
  const specs: RunSpec[] = [];
  const runner = {
    run: async (spec: RunSpec): Promise<RunResult> => {
      specs.push(spec);
      if (o.reject !== undefined) throw o.reject;
      const dir = path.join(fx.p.tasks, String(spec.task.id), 'reports');
      fs.mkdirSync(dir, { recursive: true });
      const report = path.join(dir, `${spec.name}-${specs.length}.log`);
      fs.writeFileSync(report, o.output ?? 'unit: ok\n');
      return { ok: true, code: 0, report, trackedChanges: [], ...o.result };
    },
  };
  const deps: TestRunDeps = { paths: fx.p, store: fx.store, config: o.config ?? (() => fx.cfg), worktrees: fx.wt, runner, issues: fx.issues, artifacts: fx.artifacts };
  return { tr: new TestRun(deps), specs };
}

async function card(fx: Fx): Promise<Card> {
  return seedCard(fx, await seedSpec(fx), 'card one: conf.txt line three', 'pre-judge');
}

function assertReportUnder(fx: Fx, task: number, report: unknown): string {
  assert.equal(typeof report, 'string', 'a report path');
  const dir = fs.realpathSync(artifactDir(fx.p, task));
  const real = fs.realpathSync(report as string);
  assert.ok(real.startsWith(dir + path.sep), `the report ${String(report)} is under the task's artifact dir ${dir}`);
  assert.ok(fs.lstatSync(report as string).isFile(), 'a regular file, not a link');
  return fs.readFileSync(report as string, 'utf8');
}

describe('pre-judge: merge.json unit_test in the card worktree, offline, through 6a (T1, T2)', { skip: SKIP, timeout: 60_000 }, () => {
  it('runs one script-line run for the card root in its worktree and answers ok on green', async () => {
    const fx = fixture();
    const c = await card(fx);
    const r = rig(fx);
    const ev = await r.tr.run(c.task);
    assert.equal(r.specs.length, 1, 'exactly one run');
    const spec = r.specs[0]!;
    assert.equal(spec.task.id, c.task.id, 'the report is the pre-judge task\'s');
    assert.equal(spec.root, c.root, 'the card root names the worktree');
    assert.equal(spec.line, 'script', 'offline');
    assert.equal(spec.allow, undefined, 'no allow list');
    assert.equal(fs.realpathSync(spec.cwd), fs.realpathSync(c.rec.worktree), 'in the card worktree');
    assert.deepEqual(spec.command, ['/bin/sh', '-c', UNIT], "merge.json's unit_test through a shell");
    assert.ok(spec.lockfileOk === undefined || spec.lockfileOk.length === 0, 'no lockfile is excused');
    assert.equal(ev.kind, 'script');
    assert.equal(ev.task, c.task.id);
    assert.equal(ev.ok, true);
    assert.equal(ev.conflict, undefined);
    if (ev.report !== undefined) assert.ok(fs.realpathSync(ev.report).startsWith(fs.realpathSync(path.join(fx.p.tasks, String(c.task.id))) + path.sep));
  });

  it('reads merge.json at each call: run, change unit_test, run again', async () => {
    const fx = fixture();
    const c = await card(fx);
    const projects = new Map(fx.cfg.projects);
    const pr = projects.get(KEY)!;
    projects.set(KEY, { ...pr, merge: { ...pr.merge!, unit_test: 'make check' } });
    let cur = fx.cfg;
    const r = rig(fx, { config: () => cur });
    await r.tr.run(c.task);
    cur = { ...fx.cfg, projects };
    await r.tr.run(c.task);
    assert.deepEqual(r.specs.map((x) => x.command), [['/bin/sh', '-c', UNIT], ['/bin/sh', '-c', 'make check']]);
  });
});

describe('pre-judge red: the report in the artifact dir (T3)', { skip: SKIP, timeout: 60_000 }, () => {
  it('a non-zero exit: ok false, the run\'s output in a file under <tasks>/<task>/artifacts/', async () => {
    const fx = fixture();
    const c = await card(fx);
    const out = 'FAIL: test_three expected "three" got "3"\n1 failed, 4 passed\n';
    const r = rig(fx, { output: out, result: { ok: false, code: 1, reason: 'unit: exited 1' } });
    const ev = await r.tr.run(c.task);
    assert.equal(ev.ok, false);
    assert.equal(ev.conflict, undefined, 'a red run is not a conflict');
    assert.deepEqual(Object.keys(ev).sort(), ['kind', 'ok', 'report', 'task']);
    assert.ok(assertReportUnder(fx, c.task.id, ev.report).includes(out), 'the run\'s output, whole');
  });

  it('a tracked change (exit 0): ok false, and the report names each changed path', async () => {
    const fx = fixture();
    const c = await card(fx);
    const r = rig(fx, { output: 'unit: ok\n', result: { ok: false, code: 0, trackedChanges: ['package.json', 'src/a.txt'], reason: 'unit: changed tracked files: package.json, src/a.txt' } });
    const ev = await r.tr.run(c.task);
    assert.equal(ev.ok, false);
    const text = assertReportUnder(fx, c.task.id, ev.report);
    for (const f of ['package.json', 'src/a.txt']) assert.ok(text.includes(f), `the report names ${f}`);
  });

  it('a runner rejection rejects run(): an infrastructure fault is never a red run (T4)', async () => {
    const fx = fixture();
    const c = await card(fx);
    const r = rig(fx, { reject: new Error('git: refusing to run in /x: core.fsmonitor ...') });
    await assert.rejects(r.tr.run(c.task), /fsmonitor/);
  });
});

describe('pre-judge: nothing committed, nothing moved; no unit_test (T5, T6)', { skip: SKIP, timeout: 90_000 }, () => {
  it('through the real ScriptRunner: a red run over the worker\'s uncommitted edits leaves them, the branch and the index as they were', async () => {
    const fx = fixture();
    const c = await card(fx);
    edit(c.rec.worktree, { 'conf.txt': 'one\ntwo\nRED\n', 'test/new.test.sh': 'echo new\n' });
    const head = headOf(fx, c.rec.branch);
    const before = statusOf(c.rec);
    const index = wtGit(c.rec, ['ls-files', '-s']);
    const real = new ScriptRunner({ paths: fx.p, worktrees: fx.wt, home: fx.home, bwrap: fx.bwrap });
    const n0 = fleetGit(g, fx).length;
    const tr = new TestRun({ paths: fx.p, store: fx.store, config: () => fx.cfg, worktrees: fx.wt, runner: real, issues: fx.issues, artifacts: fx.artifacts });
    const ev = await tr.run(c.task);
    assert.equal(ev.ok, false, JSON.stringify(ev));
    assert.match(assertReportUnder(fx, c.task.id, ev.report), /FAIL: a file says RED/);
    assert.equal(headOf(fx, c.rec.branch), head, 'the card branch is not moved');
    assert.equal(statusOf(c.rec), before, 'the uncommitted edits are as the worker left them');
    assert.equal(wtGit(c.rec, ['ls-files', '-s']), index, "the worker's index is unchanged");
    const verbs = fleetGit(g, fx).slice(n0).map((x) => x.args[0]);
    for (const v of ['commit-tree', 'update-ref', 'reset', 'checkout', 'merge', 'commit', 'read-tree']) {
      assert.ok(!verbs.includes(v), `fleetd ran no git ${v}`);
    }
  });

  it('green through the real ScriptRunner once the edit is fixed', async () => {
    const fx = fixture();
    const c = await card(fx);
    edit(c.rec.worktree, { 'conf.txt': 'one\ntwo\nthree, fixed\n' });
    const real = new ScriptRunner({ paths: fx.p, worktrees: fx.wt, home: fx.home, bwrap: fx.bwrap });
    const ev = await new TestRun({ paths: fx.p, store: fx.store, config: () => fx.cfg, worktrees: fx.wt, runner: real, issues: fx.issues, artifacts: fx.artifacts }).run(c.task);
    assert.equal(ev.ok, true, JSON.stringify(ev));
  });

  it('no merge.json, or an empty unit_test: nothing runs, and one issue for the engineer names unit_test', async () => {
    for (const how of ['no merge.json', 'empty unit_test'] as const) {
      const fx = fixture();
      const c = await card(fx);
      const projects = new Map(fx.cfg.projects);
      const pr = projects.get(KEY)!;
      if (how === 'no merge.json') {
        const { merge: _m, ...rest } = pr;
        projects.set(KEY, rest as typeof pr);
      } else {
        projects.set(KEY, { ...pr, merge: { ...pr.merge!, unit_test: '  ' } });
      }
      const r = rig(fx, { config: () => ({ ...fx.cfg, projects }) });
      try {
        await r.tr.run(c.task);
      } catch {
        // T6's event is open: a rejection is allowed too
      }
      assert.equal(r.specs.length, 0, `${how}: nothing ran`);
      assert.equal(fx.raised.length, 1, `${how}: one issue`);
      assert.equal(fx.raised[0]!.account, engineerOf(fx.cfg), 'for the engineer');
      assert.match(`${fx.raised[0]!.title}\n${fx.raised[0]!.text}`, /unit_test/);
    }
  });
});
