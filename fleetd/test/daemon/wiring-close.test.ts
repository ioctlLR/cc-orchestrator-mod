// Sub-item 9b: cancel, cleanup on close and the gate's git tree, wired (STEP-2-PLAN §3 9b "main"; DESIGN §4 Cleanup
// "On close fleetd removes the pipeline's worktree ... deletes its branch, prunes refs/fleet/<root>/*", §4a Out
// "fleetd pins rev to the tree it snapshots at that call", §9 completion; G46, G99, G240, 7a). The seam is
// wiring.test.ts's header; the rig is wiring-rig.ts (a software card on the stack config, facts answered by the dev
// ScriptedBackend, tests "launched" as a StopHandle).
//
// Rules pinned here [sources]:
//   C1 engine cancel of a card whose tests job is live: the workers sub-port stops that job (5a's stopTask: its
//      handle's stop or cancel is called); both pipelines (the card and its implicit spec parent) close cancelled
//      and, with no restart and no gc call, their worktrees, fleet/<card>, fleet/spec/<spec> and every ref under
//      refs/fleet/<card>/ and refs/fleet/<spec>/ are removed (G46's cleanup effect on close, ruled for 9b with
//      G240); and the account gets a completion issue event on the card's or the spec's root (G99, ruled for 9b).
//   C2 the gate's tree for a result-tool call is the tree fleetd writes from the card worktree at that call:
//      an untracked file the worker just wrote is citable, the pinned rev is a tree object in the clone holding
//      that file's bytes; a cited file absent from the worktree is denied with a reason naming it [§4a Out; 7a].
// Until src/daemon/wire.ts and src/backends/scripted.ts exist this file fails to import.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { LaunchSpec } from '../../src/backends/types.ts';
import type { CallContext } from '../../src/policy/evaluate.ts';
import type { Store } from '../../src/store/store.ts';
import { gitTry, sh } from '../helpers/git-repo.ts';
import { CARD, TEST_FILE, TEST_V1, lineCount } from '../helpers/stack-config.ts';
import { KEY, closeWorlds, fakeEsaLaunch, part, refs, until, world, type W } from './wiring-rig.ts';

afterEach(closeWorlds);

async function cardLaunched(w: W): Promise<{ store: Store; cardRoot: number; specRoot: number; spec: LaunchSpec }> {
  const { launched } = fakeEsaLaunch(w);
  await w.d.start();
  const store: Store = part(w, 'store');
  const cardRoot: number = part(w, 'engine').assign({ account: 'owner', project: KEY, template: 'software', input: CARD, created_by: 'chat' });
  part(w, 'scheduler').kick();
  const spec = await until('tests launched', () => launched[0], 30_000);
  const parent = store.pipelines.get(cardRoot)?.parent_task;
  assert.ok(typeof parent === 'number', 'the implicit spec parent (G5)');
  const specRoot = store.tasks.get(parent)!.root;
  return { store, cardRoot, specRoot, spec };
}

describe('fleetd wiring (9b): cancel, cleanup, the gate\'s tree', () => {
  it('C1: cancel stops the live job, cleans both pipelines up without a restart, and raises the completion', async () => {
    const w = await world();
    const { store, cardRoot, specRoot } = await cardLaunched(w);
    const head = sh(w.clone, ['rev-parse', 'refs/heads/main']);
    sh(w.clone, ['update-ref', `refs/fleet/${cardRoot}/9/9/1`, head]);
    const pats = [`refs/heads/fleet/${cardRoot}`, `refs/fleet/${cardRoot}/`, `refs/heads/fleet/spec/${specRoot}`, `refs/fleet/${specRoot}/`];
    const before = refs(w.clone, ...pats);
    for (const r of [`refs/heads/fleet/${cardRoot}`, `refs/heads/fleet/spec/${specRoot}`, `refs/fleet/${cardRoot}/9/9/1`]) {
      assert.ok(before.includes(r), `${r} is there before the cancel: ${JSON.stringify(before)}`);
    }
    const worktrees = [cardRoot, specRoot].map((r) => store.tasks.get(r)?.worktree).filter((x): x is string => typeof x === 'string');
    assert.equal(worktrees.length, 2, 'both worktrees recorded');
    for (const d of worktrees) assert.ok(fs.existsSync(d), d);

    await part(w, 'engine').handle({ kind: 'cancel', task: cardRoot });
    await until('the tests job stopped', () => w.log.some((l) => l.startsWith('handle.stop:') || l === 'handle.cancel'), 10_000);
    await until('cleanup on close', () => refs(w.clone, ...pats).length === 0 && worktrees.every((d) => !fs.existsSync(d)), 20_000);
    assert.deepEqual([cardRoot, specRoot].map((r) => store.pipelines.get(r)?.state), ['cancelled', 'cancelled']);
    assert.equal(refs(w.clone, 'refs/heads/main').length, 1, 'main kept');

    const completions = store.db.prepare(`SELECT i.root, i.account FROM issue_events e JOIN issues i ON i.id = e.issue
      WHERE e.kind = 'completion' AND i.root IN (?, ?)`).all(cardRoot, specRoot) as { root: number; account: string }[];
    assert.ok(completions.length >= 1, 'G99: a completion for the cancelled direct pipeline');
    assert.ok(completions.every((c) => c.account === 'owner'));
  });

  it('C2: the gate\'s tree is written from the card worktree at the call', async () => {
    const w = await world();
    const { spec } = await cardLaunched(w);
    fs.mkdirSync(path.join(spec.worktree, 'test'), { recursive: true });
    fs.writeFileSync(path.join(spec.worktree, TEST_FILE), TEST_V1);
    const ctx: CallContext = {
      backend: 'esa', type: spec.type, readOnly: false,
      task: { id: spec.task.id, worktree: spec.worktree, exchangeDir: spec.exchangeDir, artifactDir: spec.artifactDir, namedPaths: [] },
      diagnosticsPrefixes: [], executableConfig: [], stopping: false, realpath: fs.realpathSync, home: os.homedir(),
    };
    const ref = { task: spec.task.id, attempt: spec.attemptId, ctx };
    const handoff = (p: string, n: number) => ({
      tool: 'fleet_handoff',
      input: { outcome: 'done', summary: 'tests', citations: [{ header: 'The tests', citations: [{ path: p, lines: [[1, n]] }] }] },
    });
    const gate = part(w, 'gate');
    const r = await gate.check(ref, handoff(TEST_FILE, lineCount(TEST_V1)), { signal: new AbortController().signal, callId: 'c2-1' });
    assert.ok(r.allow, JSON.stringify(r));
    const rev = r.allow ? r.pinned?.[0]?.citations[0]?.rev : undefined;
    assert.match(String(rev), /^[0-9a-f]{40,64}$/, 'a pinned rev');
    assert.equal(sh(w.clone, ['cat-file', '-t', String(rev)]), 'tree');
    assert.equal(`${gitTry(w.clone, ['show', `${rev}:${TEST_FILE}`]).stdout}`, TEST_V1, 'the untracked file at the call');

    const d = await gate.check(ref, handoff('test/absent.test.mjs', 3), { signal: new AbortController().signal, callId: 'c2-2' });
    assert.equal(d.allow, false);
    assert.match(d.allow ? '' : d.reason, /test\/absent\.test\.mjs/);
  });
});
