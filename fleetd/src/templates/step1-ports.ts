// StepOnePorts: the template engine's Ports in step 1 (STEP-1-PLAN §2.4 Ports; §4 G5). Git,
// issue chats and ESA jobs do not exist until step 2, so the effects that need them are refused
// (commitGate, snapshotAndReset) or only logged (pollExternal, stopTask, deliverAnswer). Issues
// go to the store; artifacts are kept in memory for the daemon's life. The rules are pinned in
// the header of test/daemon/e2e.test.ts. No method throws synchronously; logs carry ids and
// names, never an artifact's value.

import type { TaskId } from '../domain.ts';
import type { Store } from '../store/store.ts';
import type { TaskRow } from '../store/tasks.ts';
import { log } from '../util/log.ts';
import type { IssueSpec, Ports } from './ports.ts';

const LATER = 'not available until step 2';

export class StepOnePorts implements Ports {
  readonly #store: Store;
  /** task id → artifact name → value. */
  readonly #artifacts = new Map<TaskId, Map<string, unknown>>();

  constructor(deps: { store: Store }) {
    this.#store = deps.store;
  }

  async commitGate(task: TaskRow): Promise<{ commit: string }> {
    log('warn', 'ports: commitGate refused', { task: task.id, why: LATER });
    throw new Error(`commitGate (task ${task.id}): no git workspace before step 2`);
  }

  async snapshotAndReset(root: TaskId, to: 'last_gate' | string): Promise<void> {
    log('warn', 'ports: snapshotAndReset refused', { root, to, why: LATER });
    throw new Error(`snapshotAndReset (pipeline ${root}): no git workspace before step 2`);
  }

  ownsRef(_root: TaskId, _ref: string): boolean {
    return false; // no refs exist before step 2
  }

  raiseIssue(i: IssueSpec, key?: number): void {
    try {
      const id = this.#store.issues.raise(i, key);
      log('info', 'ports: issue raised', { issue: id, account: i.account, kind: i.kind, root: i.root });
    } catch (error) {
      log('error', 'ports: raiseIssue failed', { account: i.account, kind: i.kind, root: i.root, error });
    }
  }

  pollExternal(task: TaskRow): void {
    log('warn', 'ports: pollExternal skipped', { task: task.id, why: LATER });
  }

  stopTask(task: TaskRow, why: 'cancel' | 'superseded'): void {
    log('info', 'ports: stopTask', { task: task.id, why });
  }

  async chooseType(candidates: string[], task: TaskRow): Promise<string> {
    const first = candidates[0];
    if (first === undefined) throw new Error(`chooseType (task ${task.id}): no candidates`);
    log('info', 'ports: chooseType took the first candidate', { task: task.id, type: first, of: candidates.length });
    return first;
  }

  deliverAnswer(task: TaskRow, _answer: unknown): void {
    log('info', 'ports: deliverAnswer', { task: task.id, why: LATER });
  }

  readArtifact(task: TaskRow, name: string): unknown {
    return this.#artifacts.get(task.id)?.get(name);
  }

  writeArtifact(task: TaskRow, name: string, value: unknown): void {
    let m = this.#artifacts.get(task.id);
    if (m === undefined) this.#artifacts.set(task.id, (m = new Map()));
    m.set(name, value);
    log('debug', 'ports: artifact written', { task: task.id, name });
  }
}
