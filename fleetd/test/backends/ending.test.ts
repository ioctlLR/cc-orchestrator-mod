// backends/ending.ts (owner, 2026-11-08): a result the engine refuses fails the attempt as harness instead of
// leaving it running. Pipeline 12's case on the real engine: a rung's send-back to a target that is not a node.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { deliverResult, keepOutputs } from '../../src/backends/ending.ts';
import { memoryStore, seedPipeline, seedTask } from '../helpers/store.ts';
import { tmpDir } from '../helpers/tmp.ts';
import type { EngineEvent } from '../../src/templates/engine.ts';
import { latest, one, req, row, run, setup, verdict } from '../templates/harness-4d.ts';

const settle = async (): Promise<void> => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };

describe('deliverResult', () => {
  it("a rung's refused verdict fails its attempt (harness), and the escalation climbs to the user", async () => {
    const h = setup();
    const root = h.engine.assign(req({ template: 'linear', max_attempts: 1 }));
    const a = one(h.store, root, 'a');
    await run(h, a.id);
    await h.engine.handle({ kind: 'attempt-failed', task: a.id, failure: 'died' });
    const j = latest(h.store, root, '@escalation');
    await run(h, j.id);
    const errors: string[] = [];
    deliverResult(h.engine, verdict(j.id, 'send-back', { target: 'task 13' }), (stage) => errors.push(stage));
    await settle();
    assert.deepEqual(errors, ['event'], 'the refusal is reported; the fallback itself succeeded');
    assert.equal(row(h.store, j.id).state, 'failed', 'no longer running');
    assert.equal(h.store.escalations.open(a.id)[0]?.rung, 'user');
  });

  it('a delivered result, or a refused non-result event, has no fallback', async () => {
    const calls: EngineEvent[] = [];
    const ok = { handle: async (ev: EngineEvent) => { calls.push(ev); } };
    deliverResult(ok, { kind: 'handoff', task: 3 } as EngineEvent, () => assert.fail('no error'));
    const refusing = { handle: async (ev: EngineEvent) => { calls.push(ev); throw new Error('no'); } };
    const stages: string[] = [];
    deliverResult(refusing, { kind: 'outage', task: 4 }, (s) => stages.push(s));
    await settle();
    assert.deepEqual(calls.map((c) => c.kind), ['handoff', 'outage']);
    assert.deepEqual(stages, ['event']);
  });
});

describe('keepOutputs (owner, 2026-11-09: a scout\'s answers.md reached no one)', () => {
  const fx = () => {
    const store = memoryStore();
    const root = seedPipeline(store);
    const task = seedTask(store, root, { node: 'task', fn: 'produce', state: 'running' });
    const dir = path.join(tmpDir('fleetd-outputs-'), 'artifacts');
    fs.mkdirSync(dir);
    return { store, task, dir };
  };

  it('indexes each regular file directly in the dir as an output, hashed', () => {
    const { store, task, dir } = fx();
    fs.writeFileSync(path.join(dir, 'answers.md'), '# answers\n');
    keepOutputs(store.artifacts, task, dir);
    const a = store.artifacts.get(task, 'answers.md')!;
    assert.deepEqual([a.kind, a.bytes, a.path], ['output', 10, path.join(dir, 'answers.md')]);
    assert.equal(a.sha256, crypto.createHash('sha256').update('# answers\n').digest('hex'));
  });

  it('skips links, dirs and FIFOs, fleetd\'s own <name>.json, and never replaces a fleetd artifact of that name', () => {
    const { store, task, dir } = fx();
    fs.symlinkSync('/etc/passwd', path.join(dir, 'link.md'));
    fs.mkdirSync(path.join(dir, 'sub'));
    spawnSync('/usr/bin/mkfifo', [path.join(dir, 'pipe')]);
    fs.writeFileSync(path.join(dir, 'fact-sheet.json'), '[]');
    store.artifacts.put({ task, name: 'fact-sheet', path: path.join(dir, 'fact-sheet.json'), kind: 'json', bytes: 2, sha256: 'x' });
    fs.writeFileSync(path.join(dir, 'input'), 'planted');
    store.artifacts.put({ task, name: 'input', path: '/elsewhere/input.json', kind: 'json', bytes: 2, sha256: 'y' });
    keepOutputs(store.artifacts, task, dir);
    for (const n of ['link.md', 'sub', 'pipe', 'fact-sheet.json']) assert.equal(store.artifacts.get(task, n), undefined, n);
    assert.equal(store.artifacts.get(task, 'input')!.path, '/elsewhere/input.json', 'fleetd\'s input kept');
  });

  it('a missing dir is no error', () => {
    const { store, task } = fx();
    keepOutputs(store.artifacts, task, '/nonexistent/artifacts');
  });
});
