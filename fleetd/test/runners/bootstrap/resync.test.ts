// 6b, resync (STEP-2-PLAN §3 6b, §6 G51; DESIGN §4 Bootstrap "Resync": "When a job's events (X2) ... show a
// write to an input, fleetd holds the job at its next tool boundary (X3, keeping its lease), runs a resync
// in the worktree (resolve, the policy check, fetch, build, as above), and releases it ... The resync's
// output is a report under the task; a failure or a policy ask is returned to the worker as its next
// message ... Resync time is hold time"). The watcher reads 1c's WorkerEvent stream and drives the attempt
// through its AttemptHandle (backends/types.ts); nothing new in EsaBackend.
//
// Seam (src/runners/bootstrap/resync.ts):
//   export interface ResyncDeps { bootstrap: Pick<Bootstrapper, 'resync' | 'inputs'>; worktree(root: TaskId): string }
//   export interface Watched { attemptId: number; root: TaskId; task: TaskId; handle: AttemptHandle; backend: Backend }
//   export class ResyncWatcher {
//     constructor(d: ResyncDeps);
//     watch(w: Watched): void;          // takes the inputs' baseline (their content) now
//     unwatch(attemptId: number): void;
//     feed(e: WorkerEvent): void;       // synchronous, never blocks: 1c's emit() is synchronous
//     idle(): Promise<void>;            // settles once no resync is running or queued, for any attempt
//   }
//
// Rules pinned here:
//   - Inputs are Bootstrapper.inputs(root): merge.json's `inputs`, else every listed ecosystem's own
//     `inputs`; repo-relative, matched as whole paths after resolving a call's path against the worktree.
//   - A file-write call (policy/classify.ts's: pi's write/edit `path`, Claude's Write/Edit `file_path`, per
//     the watched backend) to an input triggers on its successful `result` (the file is not written at the
//     `call`); an isError result triggers nothing. A path outside the worktree never matches.
//   - Inputs are read through the guarded reader (review 1): a FIFO or a link never blocks feed() and stands
//     as unreadable, a change.
//   - After any bash `result`, an input whose content changed since the baseline triggers (G51); unchanged,
//     nothing. The baseline is retaken after every resync.
//   - A trigger: handle.hold({ keepLease: true }); then the attempt's `held` WorkerEvent (ESA's hold()
//     returns before the job parks at its next tool boundary, ../external-subagents src/job.ts hold and
//     passHold, so a call of the same batch may still be running); then bootstrap.resync({ root, task });
//     then on a failure or an ask handle.reply(text) (the text names the report path and the reason, or the
//     ask id); then handle.release(). The reply goes before the release: ESA queues a reply to a parked
//     ("paused") job for its next prompt (src/job.ts reply, the inbox), so it is the worker's next message.
//     No reply on success. The hold spans the whole resync (resync time is hold time, not active time).
//   - One resync at a time per attempt: triggers while one runs lead to exactly one more after it (with its
//     own hold, held, resync, release).
//   - A hold that rejects (the attempt ended): no resync, idle() still settles. Unwatched or unknown
//     attempts: nothing.
//   - Bootstrapper.resync: the same phases as a bootstrap, reports under the given task (not the root),
//     asks with wait false (a held worker must not wait on a person with its lease): 'pending' → ok false
//     with the ask id and no fetch; a failure never calls failRoot.
//
// Left open: mtime-only changes, Bash paths (unchecked by design), what triggers a resync once a pending ask
// is approved, the reply's wording, a `held` that never comes (the attempt ends first), and a hold the
// scheduler placed meanwhile (ESA keeps one hold per job, so this release would end it too: G232).
//
// Until src/runners/bootstrap/{resync,index}.ts exist this file fails to import.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { AttemptHandle, WorkerEvent } from '../../../src/backends/types.ts';
import type { Backend } from '../../../src/config/types.ts';
import type { TaskId } from '../../../src/domain.ts';
import type { BootstrapResult } from '../../../src/runners/bootstrap/index.ts';
import { ResyncWatcher } from '../../../src/runners/bootstrap/resync.ts';
import { until } from '../../helpers/git-repo.ts';
import { tmpDir } from '../../helpers/tmp.ts';
import { rig } from './rig.ts';

const ROOT: TaskId = 7;
const TASK: TaskId = 9;
const A = 101;

interface Fx { wt: string; ops: string[]; calls: { root: TaskId; task: TaskId }[]; w: ResyncWatcher; result: BootstrapResult; gate?: Promise<void>; holdFails?: boolean; noHeld?: boolean }

function fx(inputs = ['package.json', 'package-lock.json'], backend: Backend = 'esa'): Fx {
  const wt = fs.realpathSync(tmpDir('fleetd-resync-'));
  for (const f of inputs) { fs.mkdirSync(path.dirname(path.join(wt, f)), { recursive: true }); fs.writeFileSync(path.join(wt, f), `${f} v1\n`); }
  const f: Fx = { wt, ops: [], calls: [], result: { ok: true, reports: [] }, w: undefined as never };
  const handle: AttemptHandle = {
    attemptId: A,
    // As ESA: hold() returns at once; the job parks later and the backend emits `held`.
    hold: async (o) => {
      if (f.holdFails) throw new Error('ended');
      f.ops.push(`hold:${o.keepLease}`);
      if (!f.noHeld) setTimeout(() => f.w.feed(ev({ type: 'held' })), 5);
    },
    release: async () => { f.ops.push('release'); },
    reply: async (t) => { f.ops.push(`reply:${t}`); },
    stop: async () => ({}), cancel: async () => {}, state: () => 'running',
  };
  f.w = new ResyncWatcher({
    worktree: () => wt,
    bootstrap: {
      inputs: () => inputs,
      resync: async (o: { root: TaskId; task: TaskId }) => { f.calls.push(o); f.ops.push('resync'); await f.gate; f.ops.push('resync-done'); return f.result; },
    },
  });
  f.w.watch({ attemptId: A, root: ROOT, task: TASK, handle, backend });
  return f;
}

let seq = 0;
const ev = (e: Record<string, unknown>): WorkerEvent => ({ attemptId: A, session: 1, at: 0, ...e }) as WorkerEvent;
/** A file-tool call and its result; returns the ops seen right after the call. Awaits idle() unless told not to. */
async function write(f: Fx, p: string, o: { tool?: string; key?: string; isError?: boolean; attempt?: number; noWait?: boolean } = {}) {
  const callId = `c${++seq}`;
  const tool = o.tool ?? 'write';
  f.w.feed({ ...ev({ type: 'call', tool, callId, input: { [o.key ?? 'path']: p, content: 'x' } }), attemptId: o.attempt ?? A });
  await new Promise((r) => setTimeout(r, 15));
  const before = [...f.ops];
  f.w.feed({ ...ev({ type: 'result', tool, callId, isError: o.isError ?? false }), attemptId: o.attempt ?? A });
  if (!o.noWait) await f.w.idle();
  return before;
}
async function bash(f: Fx, cmd: string, mutate?: () => void) {
  const callId = `b${++seq}`;
  f.w.feed(ev({ type: 'call', tool: 'bash', callId, input: { command: cmd } }));
  mutate?.();
  f.w.feed(ev({ type: 'result', tool: 'bash', callId, isError: false }));
  await f.w.idle();
}

describe('resync triggers', () => {
  it('a write to an input: on its result, hold with the lease, resync, release; nothing at the call; no reply on success', async () => {
    const f = fx();
    const atCall = await write(f, 'package.json');
    assert.deepEqual(atCall, [], 'nothing at the call');
    assert.deepEqual(f.ops, ['hold:true', 'resync', 'resync-done', 'release']);
    assert.deepEqual(f.calls, [{ root: ROOT, task: TASK }]);
  });

  const rows: { name: string; p: (f: Fx) => string; o?: Parameters<typeof write>[2]; inputs?: string[]; backend?: Backend; fires: boolean }[] = [
    { name: 'an edit by absolute path', p: (f) => path.join(f.wt, 'package-lock.json'), o: { tool: 'edit' }, fires: true },
    { name: 'a ./ path inside the worktree', p: () => './package.json', fires: true },
    { name: 'a failed write', p: () => 'package.json', o: { isError: true }, fires: false },
    { name: 'a file that is not an input', p: () => 'src/index.ts', fires: false },
    { name: 'an input name outside the worktree', p: (f) => path.join(path.dirname(f.wt), 'package.json'), fires: false },
    { name: 'a nested input, whole path', p: () => 'web/package.json', inputs: ['web/package.json'], fires: true },
    { name: 'a basename match is not a path match', p: () => 'package.json', inputs: ['web/package.json'], fires: false },
    { name: 'a read is not a write', p: () => 'package.json', o: { tool: 'read' }, fires: false },
    { name: "Claude's Write on a claude attempt", p: () => 'package.json', o: { tool: 'Write', key: 'file_path' }, backend: 'claude', fires: true },
    { name: "pi's write name on a claude attempt", p: () => 'package.json', backend: 'claude', fires: false },
    { name: 'another attempt', p: () => 'package.json', o: { attempt: A + 1 }, fires: false },
  ];
  for (const r of rows) {
    it(r.name, async () => {
      const f = fx(r.inputs, r.backend);
      await write(f, r.p(f), r.o);
      assert.equal(f.calls.length, r.fires ? 1 : 0);
    });
  }

  it('after a bash result: a changed input triggers, an unchanged one does not; the baseline is retaken', async () => {
    const f = fx();
    await bash(f, 'ls');
    assert.equal(f.calls.length, 0);
    await bash(f, 'npm pkg set dependencies.x=1', () => fs.writeFileSync(path.join(f.wt, 'package.json'), 'package.json v2\n'));
    assert.equal(f.calls.length, 1);
    await bash(f, 'ls');
    assert.equal(f.calls.length, 1, 'the resync took a new baseline');
  });

  it('review 1: an input replaced by a FIFO never blocks feed(); it counts as changed', { timeout: 5000 }, async () => {
    const f = fx();
    const p = path.join(f.wt, 'package.json');
    fs.rmSync(p);
    assert.equal(spawnSync('mkfifo', [p]).status, 0, 'harness: mkfifo');
    await bash(f, 'mkfifo package.json');
    assert.equal(f.calls.length, 1);
    await bash(f, 'ls');
    assert.equal(f.calls.length, 1, 'unchanged since the resync');
  });

  it('a write-triggered resync also resets the baseline for bash', async () => {
    const f = fx();
    fs.writeFileSync(path.join(f.wt, 'package.json'), 'package.json v2\n');
    await write(f, 'package.json');
    await bash(f, 'ls');
    assert.equal(f.calls.length, 1);
  });

  it('unwatched: nothing', async () => {
    const f = fx();
    f.w.unwatch(A);
    await write(f, 'package.json');
    assert.deepEqual(f.ops, []);
  });

  it('a hold that rejects: no resync, feed settles', async () => {
    const f = fx();
    f.holdFails = true;
    await write(f, 'package.json');
    assert.equal(f.calls.length, 0);
  });
});

describe('resync outcomes and serialization', () => {
  it('a failure: the reply names the report and reason, before the release', async () => {
    const f = fx();
    f.result = { ok: false, reason: 'npm-fetch: exited 1', report: '/state/tasks/9/reports/bootstrap-npm-fetch-1.log', reports: [] };
    await write(f, 'package.json');
    assert.equal(f.ops.length, 5);
    assert.deepEqual([f.ops[0], f.ops[1], f.ops[2], f.ops[4]], ['hold:true', 'resync', 'resync-done', 'release']);
    assert.match(f.ops[3]!, /^reply:/);
    assert.ok(f.ops[3]!.includes('/state/tasks/9/reports/bootstrap-npm-fetch-1.log'));
    assert.ok(f.ops[3]!.includes('npm-fetch: exited 1'));
  });

  it('a pending ask: the reply names the ask', async () => {
    const f = fx();
    f.result = { ok: false, reason: 'waits for approval', ask: 77, reports: [] };
    await write(f, 'package.json');
    const reply = f.ops.find((o) => o.startsWith('reply:'));
    assert.ok(reply?.includes('77'));
    assert.equal(f.ops.at(-1), 'release');
  });

  it('the resync waits for the held event, not for hold() to return', async () => {
    const f = fx();
    f.noHeld = true;
    await write(f, 'package.json', { noWait: true });
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(f.ops, ['hold:true'], 'held not yet: nothing runs beside a call still in flight');
    f.w.feed(ev({ type: 'held' }));
    await f.w.idle();
    assert.deepEqual(f.ops, ['hold:true', 'resync', 'resync-done', 'release']);
  });

  it('the hold spans the resync; triggers during it lead to exactly one more after', async () => {
    const f = fx();
    let open!: () => void;
    f.gate = new Promise((r) => { open = r; });
    await write(f, 'package.json', { noWait: true });
    assert.ok(await until(() => f.ops.includes('resync'), 2000));
    assert.deepEqual(f.ops, ['hold:true', 'resync'], 'held, resync running, not released');
    await write(f, 'package-lock.json', { noWait: true });
    await write(f, 'package.json', { noWait: true });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(f.calls.length, 1, 'not concurrent');
    open();
    await f.w.idle();
    assert.equal(f.calls.length, 2, 'one more, coalesced');
    assert.deepEqual(f.ops.filter((o) => o === 'hold:true' || o === 'release'), ['hold:true', 'release', 'hold:true', 'release']);
  });
});

describe('Bootstrapper.resync and inputs', () => {
  it('the same phases, reports under the task, asks not waited on: pending → no fetch, no failRoot', async () => {
    const r = rig();
    const task = r.store.tasks.insert({ template: 'software', node: 'implement', root: r.card, created_by: 't', max_attempts: 2, budget_active_ms: 1 });
    r.ecos.npm!.findings = [{ kind: 'build-script', package: 'sharp', detail: 'x' }];
    r.asks.answer = 'pending';
    const res = await r.boot().resync({ root: r.card, task });
    assert.equal(res.ok, false);
    assert.equal(res.ask, 42);
    assert.equal(r.asks.calls[0]!.wait, false);
    assert.equal(r.asks.calls[0]!.ask.task, task);
    assert.deepEqual(r.lines(), ['npm:resolve', 'npm:policy']);
    assert.ok(r.runner.runs.every((x) => x.spec.task.id === task && x.spec.root === r.card));
    assert.deepEqual(r.failed, []);
  });

  it('approved: fetch and build run; a failing step still fails no root', async () => {
    const r = rig();
    const task = r.store.tasks.insert({ template: 'software', node: 'implement', root: r.card, created_by: 't', max_attempts: 2, budget_active_ms: 1 });
    r.ecos.npm!.failAt = 'build';
    const res = await r.boot().resync({ root: r.card, task });
    assert.equal(res.ok, false);
    assert.ok(r.lines().includes('npm:fetch'));
    assert.deepEqual(r.failed, []);
  });

  it("inputs: merge.json's when given, else the ecosystems' own", () => {
    const r = rig({ ecos: ['npm', 'uv'] });
    assert.deepEqual(r.boot().inputs(r.card).sort(), ['npm.lock', 'npm.manifest', 'uv.lock', 'uv.manifest']);
    r.merges.get('local/afward/app')!.inputs = ['package.json'];
    assert.deepEqual(r.boot().inputs(r.card), ['package.json']);
  });
});
