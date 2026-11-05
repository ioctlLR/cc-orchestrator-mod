// 3g (G480): a green pre-judge run's report reaches judge-card as its `test-report` input (STEP-3-PLAN §3 3g second
// bullet, §6 G480; DESIGN §4 Outcomes and gates "fleetd runs merge.json's unit_test once before judge-card ... with that
// test report", §4a "The exchange dir holds one-off files only: ... a test report"; config.example/templates/software.json:
// pre-judge declares out ["test-report"], judge-card in [..., "test-report"]). A small file of its own so a local
// `implement` job can take it (plan §5); test-run.test.ts (T1–T6) stays as it is and must keep passing.
//
// Today (fact, plan §0 "Judge-card's inputs are thin"): on green, test-run returns 6a's reports/ log and writes nothing
// into the artifact dir (src/runners/test-run.ts:111); a script task has no handoff (routing.ts planScript), so
// first-turn F5 resolves judge-card's `test-report` to "no citations".
//
// Seam (src/runners/test-run.ts; land.ts's pattern for `build-ref`):
//   export interface TestRunDeps {
//     ...as today...;
//     artifacts: Pick<Ports, 'writeArtifact'>;   // NEW, required: DiskArtifacts in production
//   }
//   Callers to update with `artifacts` (each a one-line change): src/daemon/wire.ts:482 (`new TestRun({ ... })`: pass
//   the DiskArtifacts / ports.artifacts wire.ts already has), test/runners/test-run.test.ts (the rig's `deps` and the two
//   `new TestRun` calls: `artifacts: fx.artifacts`), test/runners/integrate-review.test.ts:244 (`artifacts: fx.artifacts`).
//
// Rules pinned here:
//   G1 Green: the report is a new regular file under artifactDir(paths, task.id) (writeOneOff, as red does) holding the
//      run's output, and the event's `report` is that file, not 6a's reports/ log. [G480; §4a]
//   G2 Green: the task's `test-report` artifact (writeArtifact(task, 'test-report', ...)) is a citation list: one group
//      with a non-empty header of at most policy.citation_header_words words, citing exactly that file whole (no lines,
//      seconds or region). [G480; F5 of first-turn.test.ts: a citation-list artifact is the input's citations]
//   G3 Through first-turn as built (no first-turn change needed): judge-card's first turn, with `test-report` held by the
//      pre-judge task, delivers the report into its exchange dir (`<exch>/<pre>/<file>`) and cites it there; the
//      pre-judge's artifact-dir path never appears. [§4 "with that test report"; dirs.ts D6]
//
// Left open: the report's file stem and header (`unit-test-<n>.log` with redHeader's style, or another); whether a red
// run also writes `test-report` (red never reaches judge-card: routing sends it to fix with notes.report); an
// `artifacts` row beyond what writeArtifact records.
//
// Fails today: G1 (the report is under reports/), G2 (no artifact), G3 (the input has no citations). The deps are cast
// to TestRunDeps so the file type-checks before `artifacts` joins it.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { TestRun, type TestRunDeps } from '../../src/runners/test-run.ts';
import type { RunResult, RunSpec } from '../../src/runners/run.ts';
import { artifactDir } from '../../src/ports/artifacts.ts';
import { buildFirstTurn } from '../../src/exchange/first-turn.ts';
import { ensureExchangeDir } from '../../src/exchange/dirs.ts';
import { createCitationValidator } from '../../src/policy/citations.ts';
import type { CitationGroup } from '../../src/domain.ts';
import { fsTreeView } from '../helpers/tree-view.ts';
import { SKIP, fixture, node, seedCard, seedSpec, type Fx } from './fixture-6c.ts';

const OUTPUT = 'ok 1 - adds\nok 2 - subtracts\n# pass 2\n';

/** A stand-in for 6a: writes OUTPUT to a reports/ log, as the real runner does, and answers green. */
function testRun(fx: Fx): TestRun {
  const runner = {
    run: async (spec: RunSpec): Promise<RunResult> => {
      const dir = path.join(fx.p.tasks, String(spec.task.id), 'reports');
      fs.mkdirSync(dir, { recursive: true });
      const report = path.join(dir, `${spec.name}-1.log`);
      fs.writeFileSync(report, OUTPUT);
      return { ok: true, code: 0, report, trackedChanges: [] };
    },
  };
  const deps = { paths: fx.p, store: fx.store, config: () => fx.cfg, worktrees: fx.wt, runner, issues: fx.issues, artifacts: fx.artifacts };
  return new TestRun(deps as TestRunDeps);
}

const isGroups = (v: unknown): v is CitationGroup[] => Array.isArray(v) && v.every((g) =>
  typeof g === 'object' && g !== null && typeof (g as CitationGroup).header === 'string' && Array.isArray((g as CitationGroup).citations));

describe('3g G480: a green pre-judge report is the test-report judge-card reads', { skip: SKIP, timeout: 60_000 }, () => {
  it('G1, G2: the report is a file in the artifact dir, and test-report cites it whole', async () => {
    const fx = fixture();
    const c = await seedCard(fx, await seedSpec(fx), 'card one', 'pre-judge');
    const ev = await testRun(fx).run(c.task);
    assert.equal(ev.ok, true);
    assert.equal(typeof ev.report, 'string', 'a green event names its report');
    const report = ev.report!;
    const dir = fs.realpathSync(artifactDir(fx.p, c.task.id));
    assert.ok(fs.realpathSync(report).startsWith(dir + path.sep), `${report} is under the artifact dir ${dir}, not reports/`);
    assert.ok(fs.lstatSync(report).isFile(), 'a regular file');
    assert.ok(fs.readFileSync(report, 'utf8').includes(OUTPUT), 'the run\'s output, whole');

    const art = fx.artifacts.readArtifact(c.task, 'test-report');
    assert.ok(isGroups(art), `test-report is a citation list: ${JSON.stringify(art)}`);
    assert.equal(art.length, 1, 'one group');
    const g = art[0]!;
    const words = g.header.trim().split(/\s+/).filter(Boolean).length;
    assert.ok(words > 0 && words <= fx.cfg.policy.citation_header_words, `a header within the word cap: ${g.header}`);
    assert.deepEqual(g.citations.map((x) => ({ path: x.path, lines: x.lines, seconds: x.seconds, region: x.region })),
      [{ path: report, lines: undefined, seconds: undefined, region: undefined }], 'exactly the report, whole');
  });

  it('G3: judge-card\'s first turn delivers the report into its exchange dir', async () => {
    const fx = fixture();
    const c = await seedCard(fx, await seedSpec(fx), 'card one', 'pre-judge');
    const ev = await testRun(fx).run(c.task);
    const judge = node(fx, c.root, 'judge-card', 'check', { kind: 'judge' });
    fx.store.tasks.update(judge.id, { in_artifacts: ['test-report'] });
    const attempt = fx.store.attempts.start({ task: judge.id, endpoint: 'anthropic', model: 'opus', account: 'owner', agent_type_def: {}, template_def: {} });
    const exch = ensureExchangeDir(fx.p, judge.id, attempt, 1);
    const t = await buildFirstTurn({
      paths: fx.p, store: fx.store, engine: { inputs: () => ({ 'test-report': c.task.id }) }, artifacts: fx.artifacts,
      citations: createCitationValidator(), current: () => fsTreeView(c.rec.worktree, 'rev-1'),
    }, { task: judge.id, attempt, worktree: c.rec.worktree, exchangeDir: exch });

    const copy = path.join(exch, String(c.task.id), path.basename(ev.report!));
    assert.ok(fs.existsSync(copy), `the report is delivered to ${copy}:\n${t.text}`);
    assert.ok(fs.readFileSync(copy, 'utf8').includes(OUTPUT));
    assert.ok(t.groups.some((g) => g.citations.some((x) => x.path === copy)), 'cited at its delivered path');
    assert.ok(!t.text.includes(artifactDir(fx.p, c.task.id)), 'the pre-judge\'s artifact dir never appears');
    assert.doesNotMatch(t.text, /Input "test-report"[^\n]*no citations/, t.text);
  });
});
