// backends/ending.ts (owner, 2026-11-08): a result the engine refuses fails the attempt as harness instead of
// leaving it running. Pipeline 12's case on the real engine: a rung's send-back to a target that is not a node.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { deliverResult } from '../../src/backends/ending.ts';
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
