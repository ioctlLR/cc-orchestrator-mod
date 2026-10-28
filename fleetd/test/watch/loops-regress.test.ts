// Regression rows for the 7b implementation review (try 1): the detector's fixes beyond loops.test.ts.
//
//   S4 A block of k calls whose tree hashes repeat with period k trips `sequence` (two edits that undo each other);
//      edits that keep changing the tree still do not.
//   P4 An artifact write is progress only when its (path, content) is new: rewriting the same note is not; new
//      content at the same path is.
//   P5 A relative path is the worktree's (o.worktree), as evaluate.ts resolves it; without a worktree it is not
//      read as an artifact.
//   P6 baseline(hash) marks the launch tree as seen, not progress.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { LoopDetector } from '../../src/watch/loops.ts';
import type { WorkerEvent } from '../../src/backends/types.ts';
import type { LoopsConfig } from '../../src/config/types.ts';

const CFG: LoopsConfig = {
  seq_max_len: 4, seq_repeats: 3, error_streak: 4, no_progress_ms: 1000,
  ngram: { min_output_tokens: 16000, n: 8, window: 2000, threshold: 0.5 },
};
const ART = '/state/tasks/7/artifacts';
const WT = '/state/worktrees/7';

function driver(o: ConstructorParameters<typeof LoopDetector>[1] = { artifactDir: ART }) {
  const d = new LoopDetector(CFG, o);
  let n = 0;
  let active = o?.activeMs ?? 0;
  const base = () => ({ attemptId: 1, session: 1, at: ++n });
  return {
    d,
    call(tool: string, input: unknown, x: { hash?: string; ms?: number } = {}) {
      const callId = `c${n}`;
      assert.equal(d.feed({ ...base(), type: 'call', tool, callId, input } as WorkerEvent), null);
      active += x.ms ?? 0;
      return d.feed({ ...base(), type: 'result', tool, callId, isError: false } as WorkerEvent,
        { activeMs: active, ...(x.hash !== undefined ? { treeHash: x.hash } : {}) });
    },
    request(ms: number) {
      active += ms;
      return d.feed({ ...base(), type: 'request', purpose: 'worker', ms } as WorkerEvent, { activeMs: active });
    },
  };
}

describe('review regressions: the detector', () => {
  it('S4: two edits that undo each other trip at the sixth result (k = 2)', () => {
    const x = driver();
    const out: number[] = [];
    for (let i = 0; i < 8; i++) {
      const t = x.call('edit', i % 2 ? { path: `${WT}/a`, oldText: 'y', newText: 'x' } : { path: `${WT}/a`, oldText: 'x', newText: 'y' },
        { hash: i % 2 ? 'H0' : 'H1' });
      if (t !== null) { assert.equal(t.kind, 'sequence'); assert.equal((t as { len: number }).len, 2); out.push(i); }
    }
    assert.deepEqual(out, [5]);
  });

  it('S4: the same edit pair with the tree moving on each time does not trip', () => {
    const x = driver();
    for (let i = 0; i < 8; i++) {
      assert.equal(x.call('edit', i % 2 ? { path: `${WT}/a`, oldText: 'y', newText: 'x' } : { path: `${WT}/a`, oldText: 'x', newText: 'y' },
        { hash: `H${i}` }), null);
    }
  });

  it('P4: rewriting the same note is no progress; new content at the same path is', () => {
    const x = driver();
    assert.equal(x.request(900), null);
    assert.equal(x.call('write', { path: `${ART}/notes.md`, content: 'same' }), null, 'new: progress at 900');
    assert.equal(x.request(900), null);
    assert.equal(x.call('write', { path: `${ART}/notes.md`, content: ' same\n' }), null, 'the same content (trimmed)');
    assert.equal(x.request(101)?.kind, 'no-progress');
    const y = driver();
    assert.equal(y.request(900), null);
    assert.equal(y.call('write', { path: `${ART}/notes.md`, content: 'one' }), null);
    assert.equal(y.request(900), null);
    assert.equal(y.call('write', { path: `${ART}/notes.md`, content: 'two' }), null, 'new content: progress at 1800');
    assert.equal(y.request(900), null);
  });

  it('P5: a relative path is resolved against the worktree', () => {
    const rel = '../../tasks/7/artifacts/notes.md';   // from /state/worktrees/7 to the artifact dir
    const x = driver({ artifactDir: ART, worktree: WT });
    assert.equal(x.request(900), null);
    assert.equal(x.call('write', { path: rel, content: 'n' }), null);
    assert.equal(x.request(200), null, 'progress at 900');
    const y = driver({ artifactDir: ART });
    assert.equal(y.request(900), null);
    assert.equal(y.call('write', { path: rel, content: 'n' }), null);
    assert.equal(y.request(200)?.kind, 'no-progress', 'no worktree: not an artifact');
    const z = driver({ artifactDir: ART, worktree: WT });
    assert.equal(z.request(900), null);
    assert.equal(z.call('write', { path: 'src/a.ts', content: 'n' }), null);
    assert.equal(z.request(200)?.kind, 'no-progress', 'inside the worktree: no artifact');
  });

  it('P6: the launch tree is seen, not progress', () => {
    const x = driver();
    x.d.baseline('H0');
    assert.equal(x.request(900), null);
    assert.equal(x.call('edit', { path: `${WT}/a`, oldText: 'x', newText: 'x' }, { hash: 'H0' }), null);
    assert.equal(x.request(101)?.kind, 'no-progress', 'H0 was the tree at launch');
  });
});
