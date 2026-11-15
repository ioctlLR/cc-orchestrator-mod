// D-P7: the completion of a pipeline that returned its requirements carries the writer's questions whole, so the person
// reads them in the inbox item (and the push opens it); any other close keeps its one-line text (G99).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore, seedPipeline } from '../helpers/store.ts';
import { closePort } from '../../src/ports/close.ts';
import type { RaiseIssue } from '../../src/store/issues.ts';

function world() {
  const clock = new FakeClock(T0);
  const store = memoryStore(clock);
  const raised: RaiseIssue[] = [];
  const port = closePort({
    store, clock, live: () => [],
    issues: { raiseIssue: (i: RaiseIssue) => { raised.push(i); } } as never,
    cleanup: { cleanup: async () => {} },
    worktrees: { envFor: () => { throw new Error('no worktree'); } } as never,
  });
  return { store, raised, port };
}

describe('closePort completion (D-P7)', () => {
  it('a returned pipeline\'s completion holds its questions; a plain cancel says cancelled', async () => {
    const w = world();
    const returned = seedPipeline(w.store, { template: 'spec' });
    const plain = seedPipeline(w.store, { template: 'spec' });
    const questions = '1. No done criteria.\n2. Requirement 2 conflicts with DESIGN §4 Merge.';
    w.store.tasks.update(returned, { notes: { returned: { task: 9, summary: questions } } });
    w.store.db.prepare("UPDATE pipelines SET state = 'cancelled' WHERE root IN (?, ?)").run(returned, plain);
    w.port.cleanup(returned);
    w.port.cleanup(plain);
    await w.port.settled();
    assert.equal(w.raised.length, 2);
    assert.equal(w.raised[0]?.kind, 'completion');
    assert.ok(w.raised[0]?.text.endsWith(questions), w.raised[0]?.text);
    assert.match(w.raised[0]?.text ?? '', /returned your requirements with questions/);
    assert.equal(w.raised[1]?.text, `spec pipeline ${plain} cancelled.`);
  });
});
