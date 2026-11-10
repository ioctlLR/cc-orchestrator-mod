// FleetPorts (STEP-2-PLAN.md §1 "FleetPorts", §3 0e): step 1's Ports (src/templates/ports.ts)
// implemented by delegating each method to a sub-port. Later items fill the sub-ports: git (2c),
// workers (1c, 5a), external (6d), chooser (step 3's Haiku); issues (the store) and artifacts (on
// disk, G47; test/ports/artifacts.test.ts) are this item's. main.ts swaps StepOnePorts for it in
// 9b. Here every sub-port a later item fills is an injected recording fake.
//
// Seam (src/ports/fleet-ports.ts, new, the implementer's):
//   export interface GitPort extends Pick<Ports, 'commitGate' | 'snapshotAndReset' | 'ownsRef'> {}
//   export interface WorkersPort extends Pick<Ports, 'stopTask' | 'deliverAnswer'> {}
//   export interface ExternalPort extends Pick<Ports, 'pollExternal'> {}
//   export interface IssuesPort extends Pick<Ports, 'raiseIssue'> {}
//   export interface ArtifactsPort extends Pick<Ports, 'readArtifact' | 'writeArtifact'> {}
//   export interface ChooserPort extends Pick<Ports, 'chooseType'> {}
//   export interface SubPorts { git: GitPort; workers: WorkersPort; external: ExternalPort;
//     issues: IssuesPort; artifacts: ArtifactsPort; chooser: ChooserPort }
//   export class FleetPorts implements Ports {
//     constructor(d: { store: Store; paths: Paths } & Partial<SubPorts>);
//     set(sub: Partial<SubPorts>): void;   // replaces the named sub-ports; the rest are kept
//   }
// (Type aliases instead of interfaces are fine; only the shapes are pinned.)
// src/ports/issues.ts: export class StoreIssues implements IssuesPort { constructor(d: { store: Store }) }
// 2026-11-09: a `reports` sub-port (ReportsPort, Ports.writeReport; runners/check-report.ts) defaults to logging only.
//
// Pinned rules (the plan is silent; the simplest that fits):
// - A sub-port can be set after construction (`set`): the TemplateEngine takes the ports in its
//   deps and EsaBackend (1c) takes the engine, so `workers` exists only after the engine does.
//   A call made after a set goes to the new sub-port.
// - Each Ports method calls its sub-port's method of the same name, as a method of that sub-port
//   (`this` is the sub-port), with exactly the arguments it was given (passed through, so 0b's
//   effect key reaches the sub-port without a change here), and returns what it returned (the
//   same promise outcome for commitGate, snapshotAndReset and chooseType).
// - FleetPorts adds no error handling: a sub-port's synchronous throw or rejection reaches the
//   caller unchanged (0b's outbox records it).
// - With no sub-ports set it behaves as StepOnePorts (test/daemon/e2e.test.ts's StepOnePorts
//   cases, repeated below against it): issues → StoreIssues (store.issues.raise, logged, never
//   throws); git → commitGate and snapshotAndReset reject with an Error whose message says
//   "step 2", ownsRef false; external, workers → logged no-ops; chooser → the first candidate
//   (rejects on none); artifacts → DiskArtifacts({ store, paths }), so a written artifact is on
//   disk under paths.tasks.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { memoryStore, seedPipeline } from '../helpers/store.ts';
import { removeTree } from '../helpers/tmp.ts';
import type { Store } from '../../src/store/store.ts';
import type { TaskRow } from '../../src/store/tasks.ts';
import type { Ports } from '../../src/templates/ports.ts';
import { paths, type Paths } from '../../src/daemon/paths.ts';
import { FleetPorts, type ArtifactsPort, type ChooserPort, type ExternalPort, type GitPort, type IssuesPort, type WorkersPort } from '../../src/ports/fleet-ports.ts';
import { StoreIssues } from '../../src/ports/issues.ts';

const row = (id: number, root: number): TaskRow => ({ id, root, node: 'a', state: 'running' }) as unknown as TaskRow;

let base: string;
let p: Paths;
let store: Store;

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetd-fleetports-')); // tmpDir() in a hook would go when the hook ends
  p = paths({ stateDir: path.join(base, 'state'), configDir: path.join(base, 'config'), socket: path.join(base, 'run', 'fleetd.sock') });
  store = memoryStore();
});
afterEach(() => {
  store.close();
  removeTree(base);
});

/** A recording fake whose methods need `this` (a private field), so an unbound call fails. */
class Recorder {
  readonly #calls: { method: string; args: unknown[] }[] = [];
  readonly answers: Record<string, unknown>;
  constructor(answers: Record<string, unknown> = {}) {
    this.answers = answers;
  }
  get calls(): { method: string; args: unknown[] }[] {
    return this.#calls;
  }
  protected record(method: string, args: unknown[]): unknown {
    this.#calls.push({ method, args });
    const a = this.answers[method];
    if (a instanceof Error) throw a;
    return a;
  }
}

class FakeGit extends Recorder implements GitPort {
  commitGate(...args: unknown[]): Promise<{ commit: string }> {
    return this.record('commitGate', args) as Promise<{ commit: string }>;
  }
  snapshotAndReset(...args: unknown[]): Promise<void> {
    return this.record('snapshotAndReset', args) as Promise<void>;
  }
  ownsRef(...args: unknown[]): boolean {
    return this.record('ownsRef', args) as boolean;
  }
}
class FakeWorkers extends Recorder implements WorkersPort {
  stopTask(...args: unknown[]): void {
    this.record('stopTask', args);
  }
  deliverAnswer(...args: unknown[]): void {
    this.record('deliverAnswer', args);
  }
}
class FakeExternal extends Recorder implements ExternalPort {
  pollExternal(...args: unknown[]): void {
    this.record('pollExternal', args);
  }
}
class FakeIssues extends Recorder implements IssuesPort {
  raiseIssue(...args: unknown[]): void {
    this.record('raiseIssue', args);
  }
}
class FakeArtifacts extends Recorder implements ArtifactsPort {
  readArtifact(...args: unknown[]): unknown {
    return this.record('readArtifact', args);
  }
  writeArtifact(...args: unknown[]): void {
    this.record('writeArtifact', args);
  }
}
class FakeChooser extends Recorder implements ChooserPort {
  chooseType(...args: unknown[]): Promise<string> {
    return this.record('chooseType', args) as Promise<string>;
  }
}

function fakes(): { git: FakeGit; workers: FakeWorkers; external: FakeExternal; issues: FakeIssues; artifacts: FakeArtifacts; chooser: FakeChooser } {
  const committed = Promise.resolve({ commit: 'abc123' });
  return {
    git: new FakeGit({ commitGate: committed, snapshotAndReset: Promise.resolve(), ownsRef: true }),
    workers: new FakeWorkers(),
    external: new FakeExternal(),
    issues: new FakeIssues(),
    artifacts: new FakeArtifacts({ readArtifact: { from: 'fake' } }),
    chooser: new FakeChooser({ chooseType: Promise.resolve('fixer') }),
  };
}

describe('FleetPorts: delegation to sub-ports', () => {
  it('every Ports method calls its sub-port with the same arguments and returns its answer', async () => {
    const f = fakes();
    const ports: Ports = new FleetPorts({ store, paths: p, ...f });
    const t = row(2, 1);
    const issue = { account: 'owner', kind: 'escalation', root: 1, title: 't', text: 'x' };

    assert.deepEqual(await ports.commitGate(t), { commit: 'abc123' });
    assert.equal(await ports.snapshotAndReset(1, 'last_gate'), undefined);
    assert.equal(ports.ownsRef(1, 'refs/fleet/1/a'), true);
    assert.deepEqual(f.git.calls, [
      { method: 'commitGate', args: [t] },
      { method: 'snapshotAndReset', args: [1, 'last_gate'] },
      { method: 'ownsRef', args: [1, 'refs/fleet/1/a'] },
    ]);

    assert.equal(ports.stopTask(t, 'superseded'), undefined);
    assert.equal(ports.deliverAnswer(t, { pick: 'b' }), undefined);
    assert.deepEqual(f.workers.calls, [
      { method: 'stopTask', args: [t, 'superseded'] },
      { method: 'deliverAnswer', args: [t, { pick: 'b' }] },
    ]);

    ports.pollExternal(t);
    assert.deepEqual(f.external.calls, [{ method: 'pollExternal', args: [t] }]);

    ports.raiseIssue(issue);
    assert.deepEqual(f.issues.calls, [{ method: 'raiseIssue', args: [issue] }]);

    assert.deepEqual(ports.readArtifact(t, 'brief'), { from: 'fake' });
    ports.writeArtifact(t, 'cards[]', [{ input: 'c' }]);
    assert.deepEqual(f.artifacts.calls, [
      { method: 'readArtifact', args: [t, 'brief'] },
      { method: 'writeArtifact', args: [t, 'cards[]', [{ input: 'c' }]] },
    ]);

    assert.equal(await ports.chooseType(['implementer', 'fixer'], t), 'fixer');
    assert.deepEqual(f.chooser.calls, [{ method: 'chooseType', args: [['implementer', 'fixer'], t] }]);
  });

  it('passes the very objects through (the task row is not copied)', () => {
    const f = fakes();
    const ports = new FleetPorts({ store, paths: p, ...f });
    const t = row(2, 1);
    const v = { big: 'value' };
    ports.writeArtifact(t, 'brief', v);
    assert.equal(f.artifacts.calls[0]!.args[0], t);
    assert.equal(f.artifacts.calls[0]!.args[2], v);
  });

  it('passes extra trailing arguments through unchanged (0b\'s effect key)', () => {
    const f = fakes();
    const ports = new FleetPorts({ store, paths: p, ...f });
    const t = row(2, 1);
    const call = (m: keyof Ports, ...args: unknown[]): unknown => (ports[m] as (...a: unknown[]) => unknown).apply(ports, args);
    call('stopTask', t, 'cancel', 17);
    call('raiseIssue', { account: 'owner', kind: 'k', title: 't', text: 'x' }, 18);
    call('writeArtifact', t, 'brief', 1, 19);
    void call('commitGate', t, 20);
    assert.deepEqual(f.workers.calls[0]!.args, [t, 'cancel', 17]);
    assert.deepEqual(f.issues.calls[0]!.args, [{ account: 'owner', kind: 'k', title: 't', text: 'x' }, 18]);
    assert.deepEqual(f.artifacts.calls[0]!.args, [t, 'brief', 1, 19]);
    assert.deepEqual(f.git.calls[0]!.args, [t, 20]);
  });

  it('a sub-port\'s throw and rejection reach the caller unchanged', async () => {
    const boom = new Error('process died');
    const rejected = Promise.reject(new Error('git refused'));
    rejected.catch(() => {});
    const ports = new FleetPorts({
      store, paths: p,
      issues: new FakeIssues({ raiseIssue: boom }),
      artifacts: new FakeArtifacts({ writeArtifact: boom, readArtifact: boom }),
      workers: new FakeWorkers({ stopTask: boom }),
      git: new FakeGit({ commitGate: rejected }),
    });
    const t = row(2, 1);
    assert.throws(() => ports.raiseIssue({ account: 'owner', kind: 'k', title: 't', text: 'x' }), (e) => e === boom);
    assert.throws(() => ports.writeArtifact(t, 'brief', 1), (e) => e === boom);
    assert.throws(() => ports.readArtifact(t, 'brief'), (e) => e === boom);
    assert.throws(() => ports.stopTask(t, 'cancel'), (e) => e === boom);
    await assert.rejects(ports.commitGate(t), /git refused/);
  });

  it('set() after construction replaces only the named sub-ports; later calls go to them', async () => {
    const ports = new FleetPorts({ store, paths: p });
    const t = row(2, 1);
    ports.stopTask(t, 'cancel'); // the default: logged only
    const workers = new FakeWorkers();
    ports.set({ workers });
    ports.stopTask(t, 'superseded');
    ports.deliverAnswer(t, 'yes');
    assert.deepEqual(workers.calls, [
      { method: 'stopTask', args: [t, 'superseded'] },
      { method: 'deliverAnswer', args: [t, 'yes'] },
    ]);
    // the git default is untouched by setting workers
    await assert.rejects(ports.commitGate(t), /step 2/);

    const git = new FakeGit({ commitGate: Promise.resolve({ commit: 'c1' }) });
    ports.set({ git });
    assert.deepEqual(await ports.commitGate(t), { commit: 'c1' });
    ports.stopTask(t, 'cancel');
    assert.equal(workers.calls.length, 3, 'workers kept after setting git');

    const workers2 = new FakeWorkers();
    ports.set({ workers: workers2 });
    ports.stopTask(t, 'cancel');
    assert.equal(workers.calls.length, 3);
    assert.equal(workers2.calls.length, 1);
  });

  it('a sub-port given to the constructor and the defaults mix', async () => {
    const chooser = new FakeChooser({ chooseType: Promise.resolve('judge') });
    const ports = new FleetPorts({ store, paths: p, chooser });
    assert.equal(await ports.chooseType(['a', 'b'], row(2, 1)), 'judge');
    assert.equal(ports.ownsRef(1, 'refs/heads/x'), false);
  });
});

describe('FleetPorts with no sub-ports set behaves as StepOnePorts', () => {
  const ports = (): Ports => new FleetPorts({ store, paths: p });

  it('raiseIssue writes an open issue through IssueRepo', () => {
    const fp = ports();
    const root = seedPipeline(store, { account: 'owner' });
    fp.raiseIssue({ account: 'owner', kind: 'escalation', root, title: 'needs you', text: 'details' });
    const open = store.issues.open('owner');
    assert.equal(open.length, 1);
    assert.equal(open[0]!.root, root);
    assert.equal(open[0]!.title, 'needs you');
    assert.equal(open[0]!.kind, 'escalation');
  });

  it('commitGate and snapshotAndReset fail with "step 2"; pollExternal does not throw', async () => {
    const fp = ports();
    await assert.rejects(fp.commitGate(row(2, 1)), /step 2/);
    await assert.rejects(fp.snapshotAndReset(1, 'last_gate'), /step 2/);
    assert.doesNotThrow(() => fp.pollExternal(row(2, 1)));
    assert.equal(fp.ownsRef(1, 'refs/heads/x'), false);
  });

  it('chooseType resolves the first candidate; artifacts read back; the rest are logged only', async () => {
    const fp = ports();
    assert.equal(await fp.chooseType(['implementer', 'fixer'], row(2, 1)), 'implementer');
    await assert.rejects(fp.chooseType([], row(2, 1)));
    assert.equal(fp.readArtifact(row(2, 1), 'brief'), undefined);
    fp.writeArtifact(row(2, 1), 'brief', { text: 'x' });
    assert.deepEqual(fp.readArtifact(row(2, 1), 'brief'), { text: 'x' });
    assert.equal(fp.readArtifact(row(3, 1), 'brief'), undefined);
    assert.doesNotThrow(() => fp.stopTask(row(2, 1), 'cancel'));
    assert.doesNotThrow(() => fp.deliverAnswer(row(2, 1), 'yes'));
  });

  it('the default artifacts sub-port is on disk under paths.tasks, with an index row', () => {
    const fp = ports();
    fp.writeArtifact(row(4, 1), 'cards[]', [{ input: 'c' }]);
    const file = path.join(p.tasks, '4', 'artifacts', 'cards.json');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), [{ input: 'c' }]);
    const r = store.db.prepare('SELECT task, name, path FROM artifacts').all();
    assert.deepEqual(r.map((x) => ({ ...x })), [{ task: 4, name: 'cards[]', path: file }]);
    // a second FleetPorts over the same paths reads it (nothing is held in memory)
    assert.deepEqual(new FleetPorts({ store, paths: p }).readArtifact(row(4, 1), 'cards[]'), [{ input: 'c' }]);
  });
});

describe('StoreIssues (src/ports/issues.ts)', () => {
  it('raises an open issue through store.issues.raise', () => {
    const root = seedPipeline(store, { account: 'owner' });
    new StoreIssues({ store }).raiseIssue({ account: 'owner', kind: 'wait', root, title: 'waiting', text: 'w' });
    const open = store.issues.open('owner');
    assert.equal(open.length, 1);
    assert.equal(open[0]!.kind, 'wait');
    assert.equal(open[0]!.title, 'waiting');
  });

  it('dedupes on the outbox key (0b, §2.4): a re-issued raise with the same key appends no second event', () => {
    const root = seedPipeline(store, { account: 'owner' });
    const issues = new StoreIssues({ store });
    const spec = { account: 'owner', kind: 'wait', root, title: 'waiting', text: 'w' } as const;
    issues.raiseIssue(spec, 7);
    issues.raiseIssue({ ...spec, title: 'changed' }, 7); // the re-issue after a crash
    const open = store.issues.open('owner');
    assert.equal(open.length, 1);
    assert.equal(open[0]!.title, 'waiting', 'the re-issue changed nothing');
    assert.equal(store.issues.events(open[0]!.id).length, 1);
    const ev = store.db.prepare('SELECT effect FROM issue_events').all().map((r) => ({ ...r }));
    assert.deepEqual(ev, [{ effect: 7 }], 'the event carries the key');

    issues.raiseIssue(spec, 8); // another effect on the same issue appends
    issues.raiseIssue(spec); // and so does a raise with no key
    assert.equal(store.issues.events(open[0]!.id).length, 3);
  });

  it('a store failure is logged, not thrown', () => {
    // a valid issue (it has a root), so the failure is the closed store, not raise's own validation
    const root = seedPipeline(store, { account: 'owner' });
    const issues = new StoreIssues({ store });
    store.close();
    assert.doesNotThrow(() => issues.raiseIssue({ account: 'owner', kind: 'wait', root, title: 'waiting', text: 'w' }));
    store = memoryStore(); // afterEach closes it
  });
});
