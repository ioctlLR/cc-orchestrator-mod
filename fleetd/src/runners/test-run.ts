// test-run: the card's pre-judge check, script:test (STEP-2-PLAN §3 6c; DESIGN §4 The software stack,
// Outcomes and gates "fleetd runs merge.json's unit_test once before judge-card", Bootstrap "Script runs
// change no tracked file", §4a; G170–G173, G274). The rules are pinned in the header of
// test/runners/test-run.test.ts; in short:
//
// - Project and merge.json are the card root's, read from config() at the call. No merge.json, or an empty
//   unit_test: nothing runs, and the engineer gets one issue keyed `unit-test-config:<project key>` (one per
//   project however many cards hit it). run() resolves `{ kind: 'failed' }`, which is no engine event
//   (testRunEvent → null; as G241, G370): an ok:false would send the card to fix for the config's fault and
//   cost it a review round, and a rejection would read as an infrastructure fault.
// - One 6a run on the script line (no network) in the card worktree: `/bin/sh -c <unit_test>`, report task
//   the pre-judge task, root the card root, no lockfile excused. It runs over the worker's uncommitted
//   edits and commits, moves and resets nothing.
// - Green → { script, ok: true, report }: 6a's log copied into the artifact dir and written as the task's
//   `test-report` artifact, one group citing it whole (G480; test-run-green.test.ts). Red (a non-zero exit, or 6a's tracked-change failure)
//   → { script, ok: false, report } where the report is a new file in the task's artifact dir (one-off.ts),
//   the only place 7a's delivery copies from to the fixer: a header naming the command and why it is red
//   (each changed tracked path, which the run's own output does not mention), then the run's output.
// - A runner rejection (an infrastructure fault, G172) rejects run().
// - run() delivers nothing: it returns the event for the caller (8b), as land.ts does.

import { isSetCommand } from '../cli/merge-starter.ts';
import type { FleetConfig, MergeConfig } from '../config/types.ts';
import type { Paths } from '../daemon/paths.ts';
import type { ProjectKey, TaskId } from '../domain.ts';
import type { Worktrees } from '../git/worktrees.ts';
import type { Store } from '../store/store.ts';
import type { TaskRow } from '../store/tasks.ts';
import type { EngineEvent } from '../templates/engine.ts';
import type { IssueSpec, Ports } from '../templates/ports.ts';
import { log } from '../util/log.ts';
import { engineerOf } from './forge.ts';
import { writeOneOff } from './one-off.ts';
import type { Tools } from './bootstrap/eco.ts';
import { gradleSpec } from './bootstrap/gradle.ts';
import type { RunResult, ScriptRunner } from './run.ts';

export type ScriptEvent = Extract<EngineEvent, { kind: 'script' }>;

/**
 * A pre-judge that cannot run (no unit_test): not the card's doing, so no engine event; the engineer has
 * the issue. The absent `ok`, `report` and `conflict` keep the union readable like a ScriptEvent.
 */
export interface TestRunFailed { kind: 'failed'; task: TaskId; reason: string; ok?: undefined; report?: undefined; conflict?: undefined }

export interface TestRunDeps {
  paths: Paths; store: Store; config: () => FleetConfig;
  worktrees: Pick<Worktrees, 'ensureCard' | 'envFor'>;
  runner: Pick<ScriptRunner, 'run'>;
  issues: Pick<Ports, 'raiseIssue'>;
  /** G480: a green report becomes the task's `test-report` artifact, judge-card's input. */
  artifacts: Pick<Ports, 'writeArtifact'>;
  /** The fleet's tools (Java and the Android SDK for a Gradle project, D-P10). */
  tools?: Tools;
}

/** The report name of a unit-test run (6a's reports/ and the artifact-dir copy). */
export const UNIT_TEST_REPORT = 'unit-test';

/** The event to deliver for a test-run result: none for `failed`. */
export function testRunEvent(r: ScriptEvent | TestRunFailed): ScriptEvent | null {
  return r.kind === 'failed' ? null : r;
}

/** The root's project and its merge.json with a non-empty unit_test, or why there is none (with the project key, when known). */
export function unitTestOf(store: Store, cfg: FleetConfig, root: TaskId): { key: ProjectKey; merge: MergeConfig; cmd: string } | { key?: ProjectKey; why: string } {
  const key = store.tasks.get(root)?.project ?? null;
  if (key === null) return { why: `pipeline ${root} has no project, so no merge.json unit_test to run` };
  const project = cfg.projects.get(key);
  if (project === undefined) return { key, why: `project ${key} (pipeline ${root}) is not configured, so it has no merge.json unit_test` };
  if (project.merge === undefined) return { key, why: `project ${key} has no merge.json, so pipeline ${root} has no unit_test to run` };
  const cmd = project.merge.unit_test;
  if (!isSetCommand(cmd)) {
    return { key, why: `project ${key}: its merge.json unit_test is empty or still the starter's placeholder, so pipeline ${root} has no unit tests to run` };
  }
  return { key, merge: project.merge, cmd };
}

/**
 * The engineer's issue for a project with no unit_test, keyed `unit-test-config:<project key>` (the
 * root's id when it has no project), so every card of the project raises the same one.
 */
export function raiseUnitTestIssue(issues: Pick<Ports, 'raiseIssue'>, cfg: FleetConfig, root: TaskId, key: ProjectKey | undefined, what: string, why: string): void {
  const issue: IssueSpec = {
    account: engineerOf(cfg), kind: 'unit-test-config', standalone_key: `unit-test-config:${key ?? `root-${root}`}`,
    title: `${what} cannot run: merge.json has no unit_test`, text: why,
  };
  issues.raiseIssue(issue);
}

/** The red report's header: the command, where it ran, and why it is red. */
export function redHeader(what: string, cmd: string, r: RunResult): string {
  const lines = [`${what}: merge.json unit_test \`${cmd}\` is red: ${r.reason ?? `exited ${r.code}`}`];
  if (r.trackedChanges.length > 0) {
    lines.push('', 'The run changed tracked files (a test run must change none):', ...r.trackedChanges.map((f) => `  ${f}`));
  }
  lines.push('', '--- the run\'s output ---', '');
  return lines.join('\n');
}

export class TestRun {
  readonly #d: TestRunDeps;

  constructor(d: TestRunDeps) {
    this.#d = d;
  }

  async run(task: TaskRow): Promise<ScriptEvent | TestRunFailed> {
    const root = task.root;
    const cfg = this.#d.config();
    const u = unitTestOf(this.#d.store, cfg, root);
    if ('why' in u) {
      log('warn', 'test-run: refused', { task: task.id, root, why: u.why });
      raiseUnitTestIssue(this.#d.issues, cfg, root, u.key, `the pre-judge run of card ${root}`, u.why);
      return { kind: 'failed', task: task.id, reason: u.why };
    }
    const rec = await this.#d.worktrees.ensureCard(root);
    let g: ReturnType<typeof gradleSpec>;
    try {
      g = gradleSpec({ paths: this.#d.paths, key: u.key, merge: u.merge, worktree: rec.worktree, tools: this.#d.tools ?? {}, task: task.id });
    } catch (e) {
      const why = `project ${u.key}'s Gradle environment cannot start: ${(e as Error).message}`;
      log('warn', 'test-run: refused', { task: task.id, root, why });
      this.#d.issues.raiseIssue({ account: engineerOf(cfg), kind: 'gradle-env', standalone_key: `gradle-env:${u.key}`, title: `the pre-judge run of card ${root} cannot start`, text: why });
      return { kind: 'failed', task: task.id, reason: why };
    }
    let r: RunResult;
    try {
      r = await this.#d.runner.run({
        task, root, name: UNIT_TEST_REPORT, line: 'script', cwd: rec.worktree, command: ['/bin/sh', '-c', u.cmd],
        ...(g !== undefined ? { env: g.env, ro: g.ro, rw: g.rw } : {}),
      });
    } finally {
      g?.done();
    }
    if (r.ok) {
      // G480: copied into the artifact dir (7a delivers only from there) and cited whole as judge-card's `test-report`.
      const report = writeOneOff(this.#d.paths, task.id, UNIT_TEST_REPORT, 'log', `pre-judge of card ${root} (task ${task.id}): merge.json unit_test \`${u.cmd}\` is green\n\n--- the run's output ---\n\n`, r.report);
      this.#d.artifacts.writeArtifact(task, 'test-report', [{ header: 'The pre-judge unit test run, green', citations: [{ path: report }] }]);
      return { kind: 'script', task: task.id, ok: true, report };
    }
    const report = writeOneOff(this.#d.paths, task.id, UNIT_TEST_REPORT, 'log', redHeader(`pre-judge of card ${root} (task ${task.id})`, u.cmd, r), r.report);
    log('info', 'test-run: red', { task: task.id, root, report });
    return { kind: 'script', task: task.id, ok: false, report };
  }
}
