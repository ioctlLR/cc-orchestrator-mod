// FakePorts: the template engine's effects (STEP-1-PLAN.md §2.4 Ports), recorded in call order
// and answered by the test. The contract it implements is pinned in the header of
// test/templates/engine.test.ts; in short:
//
//   src/templates/ports.ts exports
//     interface Ports {                                     // §2.4, plus readArtifact / writeArtifact (4c)
//       commitGate(task: TaskRow): Promise<{ commit: string }>;
//       snapshotAndReset(root: TaskId, to: 'last_gate' | string): Promise<void>;
//       ownsRef(root: TaskId, ref: string): boolean;
//       raiseIssue(i: { account: AccountName; kind: string; root?: TaskId; title: string; text: string }): void;
//       pollExternal(task: TaskRow): void;
//       stopTask(task: TaskRow, why: 'cancel' | 'superseded'): void;
//       chooseType(candidates: string[], task: TaskRow): Promise<string>;
//       deliverAnswer(task: TaskRow, answer: unknown): void;
//       readArtifact(task: TaskRow, name: string): unknown;           // a query: may run inside the tx
//       writeArtifact(task: TaskRow, name: string, value: unknown): void;  // an effect: after commit
//       cleanup(root: TaskId): void;                                   // 9b (G46, G240): queued by every close
//       deliverDelta(spec: TaskRow, from: TaskRow): Promise<CardDelta>;  // 3h (G483): the deliver-delta effect
//     }
//     interface SpawnItem { input: unknown; deps?: number[] }       // a list artifact's item (`cards[]`)
//
// Recording: every call appends { method, args, inTx } to `calls` at the moment it is made (an
// async method records before it resolves). `args` is a structuredClone of the arguments, so a
// TaskRow shows the row as the engine passed it, not as it is later. `inTx` is
// `store.db.isTransaction` at call time when a store was given (false otherwise): the engine
// issues effects after its transaction commits (§2.4 "effects issued after commit"), and
// `effects()` lists every call but the two queries (readArtifact, ownsRef).
//
// Answers:
// - commitGate → { commit: `gate-<n>-<task id>` }, n counting from 1 over this fake's life.
// - ownsRef(root, ref) → whether own(root, ref) was called (or `owned` seeded `${root}:${ref}`).
// - chooseType → the first candidate.
// - readArtifact(task, name) → the value last stored for (task.id, name), by setArtifact (the
//   test or the drain helper, standing in for the worker's artifact dir) or by the engine's own
//   writeArtifact; undefined when none.
// - deliverDelta(spec, from) (3h; test/templates/delta-emit.test.ts) → the value laid for (from.id, 'delta') by
//   setArtifact (standing in for the revision decompose's delta.json), as given: the fake runs no checks (the engine's
//   planDelta refuses what deltaRefusal names). Nothing laid → rejects with "delta.json missing", as the disk port
//   refuses an absent file, so a test that forgets to lay a delta sees the refusal (an escalation), not a silent delta.
// - everything else resolves or returns undefined.

import type { AccountName, TaskId } from '../../src/domain.ts';
import type { Store } from '../../src/store/store.ts';
import type { TaskRow } from '../../src/store/tasks.ts';
import type { Ports } from '../../src/templates/ports.ts';
import type { CardDelta } from '../../src/templates/engine.ts';

export type PortMethod = keyof Ports;

export interface PortCall {
  method: PortMethod;
  args: unknown[];
  inTx: boolean;
}

export interface RaisedIssue { account: AccountName; kind: string; root?: TaskId; title: string; text: string }

const QUERIES: ReadonlySet<PortMethod> = new Set<PortMethod>(['readArtifact', 'ownsRef']);

const key = (task: TaskId, name: string): string => `${task}\u0000${name}`;

export class FakePorts implements Ports {
  readonly calls: PortCall[] = [];
  /** `${root}:${ref}` entries ownsRef answers true for. */
  readonly owned: Set<string>;
  readonly #artifacts = new Map<string, unknown>();
  readonly #store: Store | undefined;
  #commits = 0;

  constructor(opts: { store?: Store; owned?: Iterable<string> } = {}) {
    this.#store = opts.store;
    this.owned = new Set(opts.owned ?? []);
  }

  // ---- test controls ----

  own(root: TaskId, ref: string): void {
    this.owned.add(`${root}:${ref}`);
  }

  /** Store an artifact value as if the task had written it to its artifact dir. */
  setArtifact(task: TaskId, name: string, value: unknown): void {
    this.#artifacts.set(key(task, name), structuredClone(value));
  }

  /** The stored value, without recording a call. */
  artifact(task: TaskId, name: string): unknown {
    return this.#artifacts.get(key(task, name));
  }

  hasArtifact(task: TaskId, name: string): boolean {
    return this.#artifacts.has(key(task, name));
  }

  /** Calls of one method, in order. */
  of(method: PortMethod): PortCall[] {
    return this.calls.filter((c) => c.method === method);
  }

  /** Every call but the queries (readArtifact, ownsRef), in order. */
  effects(): PortCall[] {
    return this.calls.filter((c) => !QUERIES.has(c.method));
  }

  /** raiseIssue's arguments, in order. */
  issues(): RaisedIssue[] {
    return this.of('raiseIssue').map((c) => c.args[0] as RaisedIssue);
  }

  /** The task ids of every stopTask call, with the reason, in order. */
  stopped(): { task: TaskId; why: string }[] {
    return this.of('stopTask').map((c) => ({ task: (c.args[0] as TaskRow).id, why: c.args[1] as string }));
  }

  /** The task ids pollExternal was called with, in order. */
  polled(): TaskId[] {
    return this.of('pollExternal').map((c) => (c.args[0] as TaskRow).id);
  }

  // ---- Ports ----

  commitGate(task: TaskRow): Promise<{ commit: string }> {
    this.#record('commitGate', [task]);
    this.#commits += 1;
    return Promise.resolve({ commit: `gate-${this.#commits}-${task.id}` });
  }

  snapshotAndReset(root: TaskId, to: 'last_gate' | string): Promise<void> {
    this.#record('snapshotAndReset', [root, to]);
    return Promise.resolve();
  }

  ownsRef(root: TaskId, ref: string): boolean {
    this.#record('ownsRef', [root, ref]);
    return this.owned.has(`${root}:${ref}`);
  }

  raiseIssue(i: { account: AccountName; kind: string; root?: TaskId; title: string; text: string }): void {
    this.#record('raiseIssue', [i]);
  }

  pollExternal(task: TaskRow): void {
    this.#record('pollExternal', [task]);
  }

  stopTask(task: TaskRow, why: 'cancel' | 'superseded'): void {
    this.#record('stopTask', [task, why]);
  }

  chooseType(candidates: string[], task: TaskRow): Promise<string> {
    this.#record('chooseType', [candidates, task]);
    const first = candidates[0];
    if (first === undefined) return Promise.reject(new Error('FakePorts.chooseType: no candidates'));
    return Promise.resolve(first);
  }

  deliverAnswer(task: TaskRow, answer: unknown): void {
    this.#record('deliverAnswer', [task, answer]);
  }

  readArtifact(task: TaskRow, name: string): unknown {
    this.#record('readArtifact', [task, name]);
    const v = this.#artifacts.get(key(task.id, name));
    return v === undefined ? undefined : structuredClone(v);
  }

  writeArtifact(task: TaskRow, name: string, value: unknown): void {
    this.#record('writeArtifact', [task, name, value]);
    this.#artifacts.set(key(task.id, name), structuredClone(value));
  }

  cleanup(root: TaskId): void {
    this.#record('cleanup', [root]);
  }

  deliverDelta(spec: TaskRow, from: TaskRow): Promise<CardDelta> {
    // 'deliverDelta' joins Ports with 3h; until then the name is cast so the fake type-checks.
    this.#record('deliverDelta' as PortMethod, [spec, from]);
    const v = this.#artifacts.get(key(from.id, 'delta'));
    if (v === undefined) return Promise.reject(new Error(`delta.json missing for task ${from.id}`));
    return Promise.resolve(structuredClone(v) as CardDelta);
  }

  #record(method: PortMethod, args: unknown[]): void {
    this.calls.push({ method, args: structuredClone(args), inTx: this.#store?.db.isTransaction ?? false });
  }
}
