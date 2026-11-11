// Sub-item 5a: a local worker may write its own job's handoff file (STEP-2-PLAN §3 5a stop bullet; DESIGN §2a X9,
// R6; §4 Loop detection; §6 Local workers; G204, ruled for the owner in 5a's test review 1). The rig is
// test/esa/backend-rig.ts; the gate is the real PolicyGate (SpyGate) behind EsaBackend's policy hook.
//
// ESA's stop with handoff 'model' and its relay ask the worker to write its note to <ESA state>/jobs/<job>/handoff.md
// (job.js paths().handoff, stopPrompt), outside the worktree and the artifact dir, so the gate's write rule denied it
// and a 'model' handoff never carried the worker's own note (G204, verified by the reviewer).
//
// Seam: none beyond replace.test.ts's (esaJobDir from src/esa/handoff-file.ts names the dir). How the gate learns the
// job's file (a CallContext field the backend fills from the job id, say) is the implementer's.
//
// Rules pinned here:
//   W1 write and edit of exactly esaJobDir(paths.esaState, <the calling job>)/handoff.md are allowed for that job's
//      attempt, with no ask; nothing else under the ESA state dir is: the job's job.json, handoff-final.md and session
//      files, a handoff.md anywhere else under the state dir, and another job's handoff file (another live attempt's,
//      also when named through `..`) stay denied.
//   W2 D-P19(1): a read-only type writes its own handoff.md too (it is ESA's job file, not the worktree); its other
//      writes outside its artifact dir stay denied.
//
// Left open: reads under the ESA state dir (still the read rule's: denied); a link planted at handoff.md. The job dir
// is bound writable into the job's sandbox (ESA job.ts:1010, R8), so the worker's bash can plant one: the gate
// compares the call's resolved path with the dir's resolution joined with `handoff.md` (a symlink resolves elsewhere)
// and refuses a handoff.md with more than one hard link.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { esaJobDir } from '../../src/esa/handoff-file.ts';
import { FILE, launchTests, rig, settle } from './backend-rig.ts';

const denied = (v: unknown): boolean => typeof v === 'object' && v !== null && (v as { deny?: unknown }).deny === true;

describe('the job\'s own handoff file (W1)', () => {
  it('write and edit of the calling job\'s handoff.md are allowed; nothing else under the ESA state dir', async () => {
    const r = rig();
    const other = await launchTests(r);
    const l = await launchTests(r);
    for (const j of [l.job, other.job]) fs.mkdirSync(path.join(esaJobDir(r.p.esaState, j), 'sessions', '1'), { recursive: true });
    const own = path.join(esaJobDir(r.p.esaState, l.job), 'handoff.md');

    assert.equal(await r.esa.run(l.job, 'write', { path: own, content: '# Handoff\nThe empty-input test is written.\n' }), 'allow');
    fs.writeFileSync(own, '# Handoff\nThe empty-input test is written.\n');
    assert.equal(await r.esa.run(l.job, 'edit', { path: own, oldText: 'written', newText: 'written and passing' }), 'allow');
    await settle();
    assert.equal(r.h.store.asks.pending().length, 0, 'no ask');

    const dir = esaJobDir(r.p.esaState, l.job);
    const refused = [
      path.join(dir, 'job.json'), path.join(dir, 'handoff-final.md'), path.join(dir, 'sessions', '1', 's.jsonl'),
      path.join(r.p.esaState, 'handoff.md'), path.join(dir, 'sessions', 'handoff.md'),
      path.join(esaJobDir(r.p.esaState, other.job), 'handoff.md'),
      path.join(esaJobDir(r.p.esaState, other.job), '..', l.job, 'sessions', '..', '..', other.job, 'handoff.md'),
    ];
    for (const p of refused) {
      assert.ok(denied(await r.esa.run(l.job, 'write', { path: p, content: 'x' })), `write denied: ${p}`);
      assert.ok(denied(await r.esa.run(l.job, 'edit', { path: p, oldText: 'a', newText: 'b' })), `edit denied: ${p}`);
      assert.equal(await r.esa.run(l.job, 'read', { path: FILE }), 'allow', 'harness: a good call resets the error streak');
    }
    assert.equal(r.h.store.attempts.get(l.attemptId)?.state, 'running', 'harness: the denies came from the rule, not a stale attempt');
    // The other attempt's job may write its own file, not this one's.
    assert.equal(await r.esa.run(other.job, 'write', { path: path.join(esaJobDir(r.p.esaState, other.job), 'handoff.md'), content: 'x' }), 'allow');
    assert.ok(denied(await r.esa.run(other.job, 'write', { path: own, content: 'x' })), 'another job\'s handoff file');
  });
});

describe('a read-only type\'s own handoff file (W2, D-P19(1))', () => {
  it('allowed, as for a writable type; a worktree write is still denied write.read-only', async () => {
    const r = rig();
    const writer = await launchTests(r);
    const l = await launchTests(r, { type: { ...writer.spec.type, read_only: true } });
    const own = path.join(esaJobDir(r.p.esaState, l.job), 'handoff.md');
    fs.mkdirSync(path.dirname(own), { recursive: true });
    assert.equal(await r.esa.run(l.job, 'write', { path: own, content: '# Handoff\n' }), 'allow');
    const v = await r.esa.run(l.job, 'write', { path: path.join(l.spec.worktree, 'x.md'), content: 'x' });
    assert.ok(denied(v), 'a worktree write');
    assert.match(String((v as { reason?: unknown }).reason), /read-only/);
  });
});
