// FleetPorts: the template engine's Ports from step 2 on (STEP-2-PLAN.md §1 "FleetPorts", §3 0e).
// Each Ports method delegates to a sub-port that a later item fills: git (2c), workers (1c, 5a),
// external (6d), chooser (step 3's Haiku); issues (the store) and artifacts (on disk, G47) are
// this item's. The rules are pinned in the header of test/ports/fleet-ports.test.ts:
// - a sub-port can be replaced after construction (set); the lookup happens at each call;
// - each method calls its sub-port's method of the same name, as a method of that sub-port, with
//   exactly the arguments it was given (rest parameters, so a trailing argument such as 0b's
//   effect key reaches the sub-port), and returns what it returned;
// - no error handling here: a throw or rejection reaches the caller unchanged;
// - with no sub-ports set, the effects that need git, workers, external checks or cleanup are refused
//   (commitGate, snapshotAndReset) or only logged; issues go to the store and artifacts to disk.
// 9b adds the `cleanup` sub-port (G46, G240: the engine's `cleanup` effect on close; main wires 6d's Cleanup).

import type { TaskId } from '../domain.ts';
import type { Paths } from '../daemon/paths.ts';
import type { Store } from '../store/store.ts';
import type { TaskRow } from '../store/tasks.ts';
import type { Ports } from '../templates/ports.ts';
import { log } from '../util/log.ts';
import { DiskArtifacts } from './artifacts.ts';
import { StoreIssues } from './issues.ts';

export type GitPort = Pick<Ports, 'commitGate' | 'snapshotAndReset' | 'ownsRef'>;
export type WorkersPort = Pick<Ports, 'stopTask' | 'deliverAnswer'>;
export type ExternalPort = Pick<Ports, 'pollExternal'>;
export type IssuesPort = Pick<Ports, 'raiseIssue'>;
export type ArtifactsPort = Pick<Ports, 'readArtifact' | 'writeArtifact' | 'copyRefusal'> & { deliverDelta?: Ports['deliverDelta'] };
export type ChooserPort = Pick<Ports, 'chooseType'>;
export type CleanupPort = Pick<Ports, 'cleanup'>;
export type ReportsPort = Required<Pick<Ports, 'writeReport'>>;

export interface SubPorts {
  git: GitPort;
  workers: WorkersPort;
  external: ExternalPort;
  issues: IssuesPort;
  artifacts: ArtifactsPort;
  chooser: ChooserPort;
  cleanup: CleanupPort;
  reports: ReportsPort;
}

const LATER = 'not available until step 2';

/** Until 2c: no git workspace, so commits and resets are refused and no ref is owned. */
class NoGit implements GitPort {
  async commitGate(task: TaskRow): Promise<{ commit: string }> {
    log('warn', 'ports: commitGate refused', { task: task.id, why: LATER });
    throw new Error(`commitGate (task ${task.id}): no git workspace before step 2`);
  }

  async snapshotAndReset(root: TaskId, to: 'last_gate' | string): Promise<void> {
    log('warn', 'ports: snapshotAndReset refused', { root, to, why: LATER });
    throw new Error(`snapshotAndReset (pipeline ${root}): no git workspace before step 2`);
  }

  ownsRef(_root: TaskId, _ref: string): boolean {
    return false;
  }
}

/** Until 1c and 5a: no worker to stop or answer; logged only. */
class NoWorkers implements WorkersPort {
  stopTask(task: TaskRow, why: 'cancel' | 'superseded'): void {
    log('info', 'ports: stopTask', { task: task.id, why });
  }

  deliverAnswer(task: TaskRow, _answer: unknown): void {
    log('info', 'ports: deliverAnswer', { task: task.id, why: LATER });
  }
}

/** Until 6d: no external checks; logged only. */
class NoExternal implements ExternalPort {
  pollExternal(task: TaskRow): void {
    log('warn', 'ports: pollExternal skipped', { task: task.id, why: LATER });
  }
}

/** Until 9b wires 6d's Cleanup: nothing removed; logged only (startup cleanup takes the leftovers later). */
class NoCleanup implements CleanupPort {
  cleanup(root: TaskId): void {
    log('info', 'ports: cleanup skipped', { root, why: 'no cleanup wired' });
  }
}

/** Until step 3's Haiku: the first candidate. */
class FirstCandidate implements ChooserPort {
  async chooseType(candidates: string[], task: TaskRow): Promise<string> {
    const first = candidates[0];
    if (first === undefined) throw new Error(`chooseType (task ${task.id}): no candidates`);
    log('info', 'ports: chooseType took the first candidate', { task: task.id, type: first, of: candidates.length });
    return first;
  }
}

/** Until wire.ts sets check-report's: no report; logged only. */
class NoReports implements ReportsPort {
  writeReport(task: TaskRow): void {
    log('info', 'ports: writeReport skipped', { task: task.id, why: 'no reports wired' });
  }
}

const KEYS: readonly (keyof SubPorts)[] = ['git', 'workers', 'external', 'issues', 'artifacts', 'chooser', 'cleanup', 'reports'];

export class FleetPorts implements Ports {
  readonly #sub: SubPorts;

  constructor(d: { store: Store; paths: Paths } & Partial<SubPorts>) {
    this.#sub = {
      git: new NoGit(),
      workers: new NoWorkers(),
      external: new NoExternal(),
      issues: new StoreIssues({ store: d.store }),
      artifacts: new DiskArtifacts({ store: d.store, paths: d.paths }),
      chooser: new FirstCandidate(),
      cleanup: new NoCleanup(),
      reports: new NoReports(),
    };
    this.set(d);
  }

  /** A copy of the current sub-ports (9b's wiring shows them). */
  subPorts(): SubPorts {
    return { ...this.#sub };
  }

  /** Replaces the named sub-ports (an undefined value is ignored); the rest are kept. */
  set(sub: Partial<SubPorts>): void {
    for (const k of KEYS) {
      const v = sub[k];
      if (v !== undefined) (this.#sub as unknown as Record<keyof SubPorts, unknown>)[k] = v;
    }
  }

  commitGate(...args: Parameters<Ports['commitGate']>): ReturnType<Ports['commitGate']> {
    return this.#sub.git.commitGate(...args);
  }

  snapshotAndReset(...args: Parameters<Ports['snapshotAndReset']>): ReturnType<Ports['snapshotAndReset']> {
    return this.#sub.git.snapshotAndReset(...args);
  }

  ownsRef(...args: Parameters<Ports['ownsRef']>): ReturnType<Ports['ownsRef']> {
    return this.#sub.git.ownsRef(...args);
  }

  raiseIssue(...args: Parameters<Ports['raiseIssue']>): ReturnType<Ports['raiseIssue']> {
    return this.#sub.issues.raiseIssue(...args);
  }

  pollExternal(...args: Parameters<Ports['pollExternal']>): ReturnType<Ports['pollExternal']> {
    return this.#sub.external.pollExternal(...args);
  }

  stopTask(...args: Parameters<Ports['stopTask']>): ReturnType<Ports['stopTask']> {
    return this.#sub.workers.stopTask(...args);
  }

  chooseType(...args: Parameters<Ports['chooseType']>): ReturnType<Ports['chooseType']> {
    return this.#sub.chooser.chooseType(...args);
  }

  deliverAnswer(...args: Parameters<Ports['deliverAnswer']>): ReturnType<Ports['deliverAnswer']> {
    return this.#sub.workers.deliverAnswer(...args);
  }

  readArtifact(...args: Parameters<Ports['readArtifact']>): ReturnType<Ports['readArtifact']> {
    return this.#sub.artifacts.readArtifact(...args);
  }

  writeArtifact(...args: Parameters<Ports['writeArtifact']>): ReturnType<Ports['writeArtifact']> {
    return this.#sub.artifacts.writeArtifact(...args);
  }

  copyRefusal(...args: Parameters<NonNullable<Ports['copyRefusal']>>): string | undefined {
    return this.#sub.artifacts.copyRefusal?.(...args);
  }

  /** 3h: the artifacts sub-port's (DiskArtifacts by default); refused when it has none. */
  deliverDelta(...args: Parameters<Ports['deliverDelta']>): ReturnType<Ports['deliverDelta']> {
    const a = this.#sub.artifacts;
    return a.deliverDelta !== undefined ? a.deliverDelta(...args) : Promise.reject(new Error('deliverDelta: no artifacts port delivers a delta'));
  }

  cleanup(...args: Parameters<Ports['cleanup']>): ReturnType<Ports['cleanup']> {
    return this.#sub.cleanup.cleanup(...args);
  }

  writeReport(...args: Parameters<ReportsPort['writeReport']>): void {
    this.#sub.reports.writeReport(...args);
  }
}
