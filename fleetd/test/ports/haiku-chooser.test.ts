// Sub-item 3i: the Haiku type chooser (STEP-3-PLAN §3 3i, §2 3i, §6 G485, G486, G489, G490; DESIGN §4 Routing,
// §7 Haiku calls, §10 "fleetd validates a type choice against the candidates it sent, retries an invalid reply once,
// then takes the first candidate"). This header is the module's whole spec.
//
// Module: src/ports/haiku-chooser.ts (new). Exports:
//
//   export const CHOOSER_TIMEOUT_MS = 20_000;                       // G485
//   export class HaikuChooser implements ChooserPort {              // ChooserPort from src/ports/fleet-ports.ts
//     constructor(d: {
//       call: typeof haiku;              // src/anthropic/haiku.ts; tests pass a stub
//       deps: HaikuDeps;                 // passed to `call` unchanged as its first argument
//       config: () => FleetConfig;       // read at each chooseType
//       store: Store;
//       meter: Pick<AnthropicMeter, 'level'>;   // level(account): number
//       systemHead: () => string;        // agents/haiku.json's prompt text (G489)
//       configDir: string;               // NEW vs the §2 sketch: where agent prompt files resolve (G486)
//       timeoutMs?: number;              // default CHOOSER_TIMEOUT_MS
//     });
//     chooseType(candidates: string[], task: TaskRow): Promise<string>;
//   }
//
// Rules of chooseType, in order:
//  1. No candidates: reject with an Error (as FirstCandidate does). One candidate: resolve it, no call.
//  2. The account is `store.pipelines.get(task.root)?.account`. Use the `task` row as given (never re-read it by id:
//     on the engine's NeedsChoice path the row is a clone from a rolled-back transaction). No pipeline row: resolve
//     the first candidate, no call (G521 below). The lookup happens synchronously, before any await: task ids are
//     INTEGER PRIMARY KEY without AUTOINCREMENT, so a rolled-back root id can be reused by a later pipeline, and a
//     lookup after an await could bill the wrong account.
//  3. Before each call (the first and the retry): if `meter.level(account) >= config().policy.anthropic_levers.cap`,
//     resolve the first candidate and make no (further) call (G490). Between `steer` and `cap` the call is made.
//  4. The call: `call(deps, { account, purpose: 'choose', system, user, timeoutMs })`, timeoutMs = d.timeoutMs ??
//     20000 (haiku() enforces it).
//     - system = systemHead() + '\n\n' + a fixed purpose paragraph (a constant: reply with exactly one candidate
//       name and nothing else). It depends on nothing per call, so it is identical across tasks (cached prefix,
//       DESIGN §6 Minimal context; G489). It must start with systemHead() exactly.
//     - user = the per-call text: one line per candidate, `<name>: <description>`, where description is the first
//       non-empty line (trimmed) of `path.resolve(configDir, config().agents.get(name).system_prompt_file)`; an
//       unknown type or unreadable file gives the line `<name>` alone. Then the node id (`task.node`) and the node's
//       input names: `nodeDef(pipeline.template_def as TemplateDef, task.node).in ?? []` (src/templates/walk.ts).
//       Nothing else: no task notes, no pipeline input, no worker text (G486).
//  5. Reply: `{ ok: true, text }` whose `text.trim()` equals one candidate exactly (case-sensitive): resolve it.
//     Any other text is invalid: retry once with the same system and user (rule 3 checked again first); a second
//     invalid reply resolves the first candidate (DESIGN §10). At most two calls per chooseType.
//  6. `{ ok: false, … }` (timeout, outage, refused, rate, …): resolve the first candidate, no retry (G485).
//     `call` rejecting, or any other throw after rule 1: resolve the first candidate. chooseType rejects only on
//     rule 1 (the scheduler's tick awaits it: engine.prepareClaim).
//     A throwing meter.level, or nodeDef throwing (the node is not in the template), is such a throw.
//  Worst case per chooseType: two calls of 20 s each plus haiku()'s 5 s SIGTERM-to-SIGKILL grace, about 50 s (G485's
//  "at most 40 s" leaves out the grace).
//  Usage is recorded by haiku() itself to the account passed (not asserted here).
//
// Wiring (src/daemon/wire.ts sets `ports.chooser` to a HaikuChooser) is in 3i but not tested here;
// test/daemon/wiring.test.ts:114 asserts the first-candidate answer for a `{ id: 1 }` task row with no pipeline,
// which rule 2 keeps true.
//
// G521 (proposed): on the spawn path (engine.ts #spawn :790-806 calls #steer inside the transaction that creates the
// child pipeline; #commitWithChoices :373-388 catches NeedsChoice after that transaction rolled back), chooseType
// gets a row whose pipeline does not exist, so the account is unknown and rule 2 takes the first candidate. Fix
// outside 3i: the engine passes the account to chooseType, or steers that case after commit.

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { CHOOSER_TIMEOUT_MS, HaikuChooser } from '../../src/ports/haiku-chooser.ts';
import type { HaikuDeps, HaikuInput, HaikuResult } from '../../src/anthropic/haiku.ts';
import type { AgentType } from '../../src/config/types.ts';
import type { TaskId } from '../../src/domain.ts';
import type { TaskRow } from '../../src/store/tasks.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { SAM_PROJECT, one, req, setup, step, type H } from '../templates/harness-4d.ts';
import type { TemplateDef } from '../../src/config/types.ts';

const HEAD = 'HAIKU-HEAD: you are the fleet\'s Haiku.';
const C = ['test-writer', 'reviewer'];
const DESC_TW = 'Writes failing tests from a card.';
const DESC_RV = 'Reviews a diff against its card.';
const SECRET = 'WORKER-TEXT-SENTINEL-7f3a';
/** Distinctive node id and input name, so `includes` cannot match by accident. */
const PICK_T: TemplateDef = {
  name: 'pick-t', input: 'spec-brief', workspace: 'git',
  nodes: [{ id: 'pick-node', function: 'produce', by: 'implementer', in: ['spec-brief'] }],
};

type Answer = HaikuResult | Error | (() => HaikuResult);
interface Rig { chooser: HaikuChooser; calls: HaikuInput[]; answers: Answer[]; level: { n: number } }

let h: H;
beforeEach(() => {
  h = setup();
  h.cfg.templates.set(PICK_T.name, structuredClone(PICK_T));
});

/** Called inside a test (tmpDir's cleanup attaches to the running test, so not from beforeEach). */
function promptDir(): string {
  const dir = tmpDir();
  mkdirSync(join(dir, 'prompts'));
  // First lines differ from the names, so a description test cannot pass by echoing the name.
  writeFileSync(join(dir, 'prompts', 'test-writer.md'), `\n${DESC_TW}\nmore text\n`);
  writeFileSync(join(dir, 'prompts', 'reviewer.md'), `${DESC_RV}\n`);
  return dir;
}

const ok = (text: string): HaikuResult => ({ ok: true, text, usage: [] });

function rig(answers: Answer[], level = 0, timeoutMs?: number): Rig {
  const calls: HaikuInput[] = [];
  const lv = { n: level };
  const deps = { marker: 'deps' } as unknown as HaikuDeps;
  const call = async (d: HaikuDeps, i: HaikuInput): Promise<HaikuResult> => {
    assert.equal(d, deps, 'deps passed unchanged');
    calls.push(structuredClone(i));
    const a = answers.shift() ?? ok('reviewer');
    if (a instanceof Error) throw a;
    return typeof a === 'function' ? a() : a;
  };
  const chooser = new HaikuChooser({
    call: call as never, deps, config: () => h.cfg, store: h.store,
    // Only the task's account ('second' in taskA) is near the cap: a level read for another account reads 0.
    meter: { level: (acct: string) => (acct === 'second' ? lv.n : 0) } as never,
    systemHead: () => HEAD, configDir: promptDir(), ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
  return { chooser, calls, answers, level: lv };
}

/** pick-t's node `pick-node` (in: ['spec-brief']) on the second person's project; pipeline input and notes carry SECRET. */
function taskA(): TaskRow {
  const root = h.engine.assign(req({ template: 'pick-t', project: SAM_PROJECT, account: 'second', input: SECRET }));
  const a = one(h.store, root, 'pick-node');
  h.store.tasks.update(a.id, { notes: { said: SECRET } });
  return h.store.tasks.get(a.id) as TaskRow;
}

describe('HaikuChooser (3i; DESIGN §10, §7; G485, G486, G489, G490)', () => {
  it('a valid reply, trimmed, is taken after one call on the pipeline\'s account, purpose choose, 20 s bound', async () => {
    const r = rig([ok(' reviewer\n')]);
    assert.equal(await r.chooser.chooseType(C, taskA()), 'reviewer');
    assert.equal(r.calls.length, 1);
    assert.equal(r.calls[0]?.account, 'second');
    assert.equal(r.calls[0]?.purpose, 'choose');
    assert.equal(r.calls[0]?.timeoutMs, 20_000);
    assert.equal(CHOOSER_TIMEOUT_MS, 20_000);
  });

  it('input: stable system from the head; user names candidates with descriptions, node and inputs, no worker text', async () => {
    const r = rig([ok('reviewer'), ok('reviewer')]);
    const t = taskA();
    await r.chooser.chooseType(C, t);
    // Another node id, other input names, another candidate set: system must not change (G489).
    const other = one(h.store, h.engine.assign(req({ template: 'steer-t' })), 'a');
    await r.chooser.chooseType(['implementer', 'reviewer'], other);
    const [a, b] = r.calls as [HaikuInput, HaikuInput];
    assert.ok(a.system.startsWith(HEAD), 'the head first (G489)');
    assert.equal(a.system, b.system, 'system is the same for every choice (cached prefix)');
    assert.ok(a.user.includes(`test-writer: ${DESC_TW}`), a.user);
    assert.ok(a.user.includes(`reviewer: ${DESC_RV}`), a.user);
    assert.equal(t.node, 'pick-node');
    assert.ok(a.user.includes('pick-node'), 'the node id');
    assert.ok(a.user.includes('spec-brief'), 'the node\'s input names');
    assert.ok(b.user.includes('implementer'), 'the second choice\'s own candidates');
    assert.ok(!(a.system + a.user).includes(SECRET), 'no task notes or pipeline input (G486)');
  });

  it('timeoutMs given to the constructor overrides the 20 s default', async () => {
    const r = rig([ok('reviewer')], 0, 5);
    await r.chooser.chooseType(C, taskA());
    assert.equal(r.calls[0]?.timeoutMs, 5);
  });

  it('a throwing meter, or a node missing from the template: the first candidate, no call', async () => {
    const r = rig([ok('reviewer')]);
    const boom = new HaikuChooser({
      call: (async (_d: HaikuDeps, i: HaikuInput) => { r.calls.push(i); return ok('reviewer'); }) as never,
      deps: {} as HaikuDeps, config: () => h.cfg, store: h.store, meter: { level: () => { throw new Error('meter'); } } as never,
      systemHead: () => HEAD, configDir: promptDir(),
    });
    assert.equal(await boom.chooseType(C, taskA()), 'test-writer');
    assert.equal(await r.chooser.chooseType(C, { ...taskA(), node: 'no-such-node' }), 'test-writer');
    assert.equal(r.calls.length, 0);
  });

  it('an unknown type or an unreadable prompt file gives the name alone', async () => {
    const r = rig([ok('ghost')]);
    (h.cfg.agents.get('reviewer') as AgentType).system_prompt_file = 'prompts/missing.md';
    assert.equal(await r.chooser.chooseType(['ghost', 'reviewer'], taskA()), 'ghost');
    assert.match(r.calls[0]?.user ?? '', /^ghost$/m);
    assert.match(r.calls[0]?.user ?? '', /^reviewer$/m);
  });

  it('an invalid reply is retried once with the same input; the valid retry is taken', async () => {
    const r = rig([ok('I would pick the reviewer.'), ok('reviewer')]);
    assert.equal(await r.chooser.chooseType(C, taskA()), 'reviewer');
    assert.equal(r.calls.length, 2);
    assert.deepEqual(r.calls[1], r.calls[0]);
  });

  it('two invalid replies: the first candidate, after exactly two calls', async () => {
    const r = rig([ok('Reviewer'), ok('implementer'), ok('reviewer')]);
    assert.equal(await r.chooser.chooseType(C, taskA()), 'test-writer');
    assert.equal(r.calls.length, 2);
  });

  for (const error of ['timeout', 'outage', 'refused', 'rate'] as const) {
    it(`a failed call (${error}): the first candidate, no retry`, async () => {
      const r = rig([{ ok: false, error, reason: 'x' }, ok('reviewer')]);
      assert.equal(await r.chooser.chooseType(C, taskA()), 'test-writer');
      assert.equal(r.calls.length, 1, 'the stub\'s second answer would have been reviewer');
    });
  }

  it('a rejecting call: the first candidate, never a rejection', async () => {
    const r = rig([new Error('boom'), ok('reviewer')]);
    assert.equal(await r.chooser.chooseType(C, taskA()), 'test-writer');
    assert.equal(r.calls.length, 1);
  });

  it('meter at or above the cap: no call; between steer and cap: the call is made (G490)', async () => {
    const { steer, cap } = h.cfg.policy.anthropic_levers;
    const capped = rig([ok('reviewer')], cap);
    assert.equal(await capped.chooser.chooseType(C, taskA()), 'test-writer');
    assert.equal(capped.calls.length, 0);
    const near = rig([ok('reviewer')], (steer + cap) / 2);
    assert.equal(await near.chooser.chooseType(C, taskA()), 'reviewer');
    assert.equal(near.calls.length, 1);
  });

  it('the cap reached after an invalid first reply: no retry', async () => {
    const r = rig([]);
    r.answers.push(() => { r.level.n = h.cfg.policy.anthropic_levers.cap; return ok('nonsense'); }, ok('reviewer'));
    assert.equal(await r.chooser.chooseType(C, taskA()), 'test-writer');
    assert.equal(r.calls.length, 1);
  });

  it('no pipeline row for the task (the spawn path, G521): the first candidate, no call', async () => {
    const r = rig([ok('reviewer')]);
    const t = { ...taskA(), root: 99_999 as TaskId };
    assert.equal(await r.chooser.chooseType(C, t), 'test-writer');
    assert.equal(r.calls.length, 0);
  });

  it('one candidate: taken with no call; none: rejects', async () => {
    const r = rig([ok('reviewer')]);
    assert.equal(await r.chooser.chooseType(['test-writer'], taskA()), 'test-writer');
    assert.equal(r.calls.length, 0);
    await assert.rejects(r.chooser.chooseType([], taskA()));
  });

  it('end to end on the engine: steering on, a two-item local_equivalent, the task runs as Haiku\'s reply', async () => {
    const r = rig([ok('reviewer')]);
    (h.cfg.agents.get('fact-gatherer') as AgentType).local_equivalent = [...C];
    h.steer.owner = true;
    h.ports.chooseType = (c: string[], t: TaskRow): Promise<string> => r.chooser.chooseType(c, t);
    const root = h.engine.assign(req({ template: 'steer-t' }));
    await step(h, one(h.store, root, 'a').id, { outcome: 'done' });
    const b = one(h.store, root, 'b');
    assert.equal(r.calls.length, 1);
    assert.equal(r.calls[0]?.account, 'owner');
    assert.equal(b.agent_type, 'reviewer');
    assert.deepEqual(b.performer, { kind: 'agent', type: 'reviewer' });
  });
});
