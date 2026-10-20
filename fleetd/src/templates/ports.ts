// The template engine's effects (STEP-1-PLAN.md §2.4 Ports; DESIGN §4). Fakes in step 1
// (test/helpers/fake-ports.ts), real in steps 2 and 3. The contract is pinned in the header of
// test/templates/engine.test.ts.
//
// Every method but the two queries (readArtifact, ownsRef) is an effect: the engine calls it
// only after its transaction commits, in the order the transaction queued it. The queries are
// synchronous and may be called inside the transaction.

import type { AccountName, TaskId } from '../domain.ts';
import type { TaskRow } from '../store/tasks.ts';

export interface IssueSpec { account: AccountName; kind: string; root?: TaskId; title: string; text: string }

export interface Ports {
  /** §4 Commits: at a gate's accept (4d). */
  commitGate(task: TaskRow): Promise<{ commit: string }>;
  /** §4 Revisions, rollback_to (4d). */
  snapshotAndReset(root: TaskId, to: 'last_gate' | string): Promise<void>;
  /** A query: whether a rollback_to ref belongs to the pipeline (4d). */
  ownsRef(root: TaskId, ref: string): boolean;
  raiseIssue(i: IssueSpec): void;
  /** A check by external:<name>; answered later with an 'external' event. */
  pollExternal(task: TaskRow): void;
  /** A running worker's task was cancelled or superseded. */
  stopTask(task: TaskRow, why: 'cancel' | 'superseded'): void;
  /** Haiku in step 3; the first candidate in fakes (4d, steering). */
  chooseType(candidates: string[], task: TaskRow): Promise<string>;
  /** needs-input → running (4d). */
  deliverAnswer(task: TaskRow, answer: unknown): void;
  /** A query: a completed task's declared `out` artifact (step 2: its artifact dir); undefined when none. */
  readArtifact(task: TaskRow, name: string): unknown;
  /** An effect: the pipeline input on its root, and the implicit spec parent's `cards[]` on its decompose. */
  writeArtifact(task: TaskRow, name: string, value: unknown): void;
}

/** One item of a list artifact (`cards[]`, `qa-runs[]`); `deps` are 0-based indices of earlier items of the same list. */
export interface SpawnItem { input: unknown; deps?: number[] }
