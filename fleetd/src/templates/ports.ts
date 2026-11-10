// The template engine's effects (STEP-1-PLAN.md §2.4 Ports; DESIGN §4). Fakes in step 1
// (test/helpers/fake-ports.ts), real in steps 2 and 3. The contract is pinned in the header of
// test/templates/engine.test.ts.
//
// Every method but the two queries (readArtifact, ownsRef) is an effect: the engine calls it
// only after its transaction commits, in the order the transaction queued it. The queries are
// synchronous and may be called inside the transaction.
//
// The outbox (STEP-2-PLAN §2.4, 0b): every effect method takes, last, `key`, the id of the
// effects row it is issued for. A re-issue after a crash passes the same key, so a port can
// dedupe on it; the engine always passes it (optional here so a port that needs no dedupe, or a
// fake, may leave it out).

import type { AccountName, TaskId } from '../domain.ts';
import type { TaskRow } from '../store/tasks.ts';
import type { CardDelta } from './engine.ts';

/** Exactly one of `root` and `standalone_key` (a key of its own, e.g. `unit-test-config:<project>`): the store upserts by either. */
export interface IssueSpec { account: AccountName; kind: string; root?: TaskId; standalone_key?: string; title: string; text: string }

export interface Ports {
  /** §4 Commits: at a gate's accept (4d). */
  commitGate(task: TaskRow, key?: number): Promise<{ commit: string }>;
  /** §4 Revisions, rollback_to (4d). */
  snapshotAndReset(root: TaskId, to: 'last_gate' | string, key?: number): Promise<void>;
  /** A query: whether a rollback_to ref belongs to the pipeline (4d). */
  ownsRef(root: TaskId, ref: string): boolean;
  raiseIssue(i: IssueSpec, key?: number): void;
  /** An effect at a user check's entry (check-report.ts): the check's `report` artifact, built and written in the
   *  background; never throws. Absent: no report. */
  writeReport?(task: TaskRow, key?: number): void;
  /** A check by external:<name>; answered later with an 'external' event. */
  pollExternal(task: TaskRow, key?: number): void;
  /** A running worker's task was cancelled or superseded. */
  stopTask(task: TaskRow, why: 'cancel' | 'superseded', key?: number): void;
  /** Haiku in step 3; the first candidate in fakes (4d, steering). `o.account` is the task's pipeline's account,
   *  given because the row may come from a rolled-back transaction whose pipeline row does not exist (G521). */
  chooseType(candidates: string[], task: TaskRow, o?: { account: AccountName }): Promise<string>;
  /** needs-input → running (4d). */
  deliverAnswer(task: TaskRow, answer: unknown, key?: number): void;
  /** A query: a completed task's declared `out` artifact (step 2: its artifact dir); undefined when none. */
  readArtifact(task: TaskRow, name: string): unknown;
  /** An effect: the pipeline input on its root, and the implicit spec parent's `cards[]` on its decompose. With
   *  `o.from` (a spawn's list holder, 3d): the value's citations of from's artifact dir are copied and cited in task's. */
  writeArtifact(task: TaskRow, name: string, value: unknown, key?: number, o?: { from?: TaskId }): void;
  /** A query (3d, G528): why writeArtifact with `from` would refuse `value`, or undefined; read-only. Absent: never. */
  copyRefusal?(from: TaskRow, value: unknown): string | undefined;
  /** §4 Cleanup (G46, G240): a closed or cancelled pipeline's leftovers removed; fire and forget, idempotent
   *  (startup cleanup re-runs what a crash left). */
  cleanup(root: TaskId, key?: number): void;
  /** An effect (3h, G483): `from`'s delta.json for the spec's revision round, read and checked (checkDelta, and the
   *  card files' copy check, `o.maxCards` the engine's policy.max_cards) before anything changes; rejects with the reason. */
  deliverDelta(spec: TaskRow, from: TaskRow, key: number | undefined, o: { maxCards: number }): Promise<CardDelta>;
}

/** One item of a list artifact (`cards[]`, `qa-runs[]`); `deps` are 0-based indices of earlier items of the same list. */
export interface SpawnItem { input: unknown; deps?: number[] }
