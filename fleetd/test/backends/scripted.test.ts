// Sub-item 9b: ScriptedBackend, the dev stand-in for Anthropic-typed nodes until item 4 (STEP-2-PLAN §1 "Anthropic
// seams", §3 9b, §6 G54; DESIGN §0 attempt, §4 Outcomes and gates, §4a Out, §10 fleet_handoff/fleet_verdict).
// World: harness-4d (basic tree, real TemplateEngine over FakePorts, the claim wrapper that writes attempts rows), a
// real PolicyGate (citations validated against an fs tree of a tmp worktree), a tmp config dir whose scripted/ is
// test/fixtures/config/exit-run/scripted/ unless a test writes its own.
//
// Seam (the implementer's):
//   src/backends/scripted.ts
//     export interface ScriptedDeps {
//       configDir: string;                    // answers are read from <configDir>/scripted/<type name>.json
//       dev: boolean;                         // false: the constructor throws (G54: "refused without --dev")
//       gate: Pick<PolicyGate, 'check'>;      // every answer is a result-tool call through the gate, as a claude
//       engine: Pick<TemplateEngine, 'handle'>;   // backend's are (ctx.backend 'claude', readOnly, G11)
//       store: Store; config: () => FleetConfig; clock: Clock;
//     }
//     export class ScriptedBackend implements AgentBackend { readonly kind: 'scripted'; constructor(d: ScriptedDeps) }
//   <config>/scripted/<type>.json: { "<node id>": Step[] }, one list per node the type performs, in order:
//     { "handoff": { "outcome": "done"|"blocked"|"gave-up", "summary": string, "review"?: "accept"|"changes",
//                    "cite"?: [{ "header": string, "file": <a file in scripted/> }] } }
//     { "verdict": { "decision": "accept"|"send-back"|"spec-revision"|"escalate", "target"?: string, "notes": string
//                    | { "kind", "text" }, "revised"?: [{ "header": string, "file": <a file in scripted/> }] } }   (S9, 3l)
//
// Rules pinned here [sources]:
//   S1 Without dev the constructor throws an Error naming --dev [G54].
//   S2 Which answer: the file of the spec's type, its list under the task's node, at index i = how many earlier
//      tasks of that node the task's pipeline holds (lower seq). So a send-back's second judge-tests takes the
//      second verdict, every attempt of one task takes the same answer, and a restart changes nothing (no cursor
//      in memory) [G54 "verdicts in order"; DESIGN §0 "a send-back is not an attempt"].
//   S3 A missing file, a node it does not list, i past the list's end, or a cite file that is missing or not
//      inside scripted/: launch rejects with an Error naming the file, and nothing reaches the gate or the
//      engine (8b's L2 then fails the attempt 'harness') [G54; loop-tick.test.ts L2].
//   S4 launch resolves with a 'running' handle before the answer is delivered: the task is still running then (the
//      loop registers the handle first) [loop-tick.test.ts L1, L3].
//   S5 handoff: each cite file is copied byte for byte to <spec.artifactDir>/<its basename> and cited there by
//      absolute path, lines [[1, its line count]], under its header; the gate checks fleet_handoff { outcome,
//      summary, review?, citations }; allowed, the engine gets the handoff with the gate's pinned citations
//      [§4a Out "a one-off file it wrote to its artifact dir"; §16 step 2 "its fact sheet written by hand"].
//   S6 verdict: the gate checks fleet_verdict { decision, target?, notes, citations: [] }; allowed, the engine gets
//      the verdict with them [§10; G60 "judge-tests' fixed verdicts"].
//   S7 A denied answer: the engine gets attempt-failed 'harness' for the task (a script that cannot be answered
//      is fleetd's fault, retried under max_attempts like ESA's harness errors, G39).
//   S8 Each answer writes the gate's one tool_calls row on spec.attemptId. Once delivered the handle is 'ended' and
//      live() no longer lists it. stop() ends it and returns no handoff (a scripted answer leaves none);
//      cancel() ends it; hold() and release() resolve and change nothing (Anthropic types are never held, §5).
//   S9 (3l; the 3h rulings, 2026-11-05 night: "for 3l, scripted.ts's verdict schema needs `revised`"; G484 amended,
//      G594; DESIGN §4 Revisions, §10 fleet_verdict): a verdict step also takes
//        "notes": string | { "kind": "reqs-change"|"clarification", "text": string },
//        "revised"?: [{ "header": string, "file": <a file in scripted/> }]
//      revised files are checked and copied as S3 and S5 check and copy a handoff's cite files (into spec.artifactDir at
//      their path under scripted/, cited whole by absolute path, lines [[1, n]]), and the call is fleet_verdict
//      { decision, target?, notes, revised?, citations: [] }. So a scripted spec-revision on an @escalation rung with a
//      valid `revised` passes the gate (one allow row) and the engine gets the verdict with those notes and that
//      `revised`. Control: the same requirements change without `revised` is denied by the gate (G484 amended: required on a
//      requirements change), so the attempt fails 'harness' (S7): the script never bypasses the gate's check.
// Left open: a scripted fleet_escalate or fleet_ask (no step kind); `review` steps for a reviewer typed as
// Anthropic (none is); answers for nodes reached only after step 2's cut (judge-card).
//
// Until src/backends/scripted.ts exists this file fails to import.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { ScriptedBackend } from '../../src/backends/scripted.ts';
import type { AttemptHandle, LaunchSpec } from '../../src/backends/types.ts';
import { createCitationValidator } from '../../src/policy/citations.ts';
import { PolicyGate } from '../../src/policy/gate.ts';
import type { TaskRow } from '../../src/store/tasks.ts';
import type { EngineEvent } from '../../src/templates/engine.ts';
import { removeTree, tmpDir } from '../helpers/tmp.ts';
import { fsTreeView } from '../helpers/tree-view.ts';
import { FACT_SHEET, SCRIPTED_DIR, lineCount } from '../helpers/stack-config.ts';
import { cardAt, drain, handoff, instances, latest, one, run, setup, specWithCards, type H } from '../templates/harness-4d.ts';

interface W {
  h: H; root: string; wt: string; configDir: string; handled: EngineEvent[];
  gate: PolicyGate; backend: ScriptedBackend;
}

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) removeTree(r); });

/** scripted: undefined copies the exit-run fixtures; else these files are written into <config>/scripted/. */
function world(o: { scripted?: Record<string, string>; dev?: boolean } = {}): W {
  const h = setup();
  const root = fs.realpathSync(tmpDir('fleetd-scripted-'));
  roots.push(root);
  const wt = path.join(root, 'wt');
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'src', 'a.ts'), 'one\ntwo\nthree\n');
  const configDir = path.join(root, 'config');
  const dir = path.join(configDir, 'scripted');
  if (o.scripted === undefined) fs.cpSync(SCRIPTED_DIR, dir, { recursive: true });
  else {
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, body] of Object.entries(o.scripted)) fs.writeFileSync(path.join(dir, name), body);
  }
  const handled: EngineEvent[] = [];
  const handle = h.engine.handle.bind(h.engine);
  h.engine.handle = async (ev: EngineEvent): Promise<void> => { handled.push(structuredClone(ev)); await handle(ev); };
  const gate = new PolicyGate({
    store: h.store, config: () => h.cfg, clock: h.clock, engine: h.engine, citations: createCitationValidator(),
    tree: () => fsTreeView(wt, 'rev1'),
  });
  const backend = new ScriptedBackend({
    configDir, dev: o.dev ?? true, gate, engine: h.engine, store: h.store, config: () => h.cfg, clock: h.clock,
  });
  return { h, root, wt, configDir, handled, gate, backend };
}

function specFor(w: W, task: TaskRow, type: string): LaunchSpec {
  const att = w.h.store.attempts.byTask(task.id).find((a) => a.state === 'running');
  assert.ok(att, `task ${task.id} (${task.node}) has a running attempts row`);
  const t = w.h.cfg.agents.get(type);
  assert.ok(t, `agent type ${type}`);
  const artifactDir = path.join(w.root, 'tasks', String(task.id), 'artifacts');
  const exchangeDir = path.join(w.root, 'tasks', String(task.id), 'exchange', `${att.id}-1`);
  for (const d of [artifactDir, exchangeDir]) fs.mkdirSync(d, { recursive: true });
  return {
    task, attemptId: att.id, attemptN: att.n, type: t, account: 'owner', worktree: w.wt,
    gitDir: path.join(w.root, 'git'), artifactDir, exchangeDir, firstTurn: `first turn of task ${task.id}`, replacement: false,
  };
}

async function until(what: string, ok: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const ofTask = (w: W, task: number): EngineEvent[] => w.handled.filter((e) => 'task' in e && e.task === task && e.kind !== 'started');
const ended = (h: AttemptHandle): boolean => h.state() === 'ended';

describe('ScriptedBackend (G54)', () => {
  it('S1: refused without --dev', () => {
    assert.throws(() => world({ dev: false }), /--dev/);
  });

  it('S4, S5, S8: facts ends with a handoff citing the hand-written fact sheet, copied into its artifact dir', async () => {
    const w = world();
    const cardRoot = await cardAt(w.h, 'facts');
    const facts = latest(w.h.store, cardRoot, 'facts');
    const spec = specFor(w, facts, 'fact-gatherer');
    const handle = await w.backend.launch(spec);

    assert.equal(w.backend.kind, 'scripted');
    assert.equal(handle.attemptId, spec.attemptId);
    assert.equal(handle.state(), 'running', 'S4: running when launch resolves');
    assert.equal(w.h.store.tasks.get(facts.id)?.state, 'running', 'S4: nothing delivered before launch resolved');
    assert.deepEqual(w.backend.live(), [handle]);

    await until('the handoff', () => ofTask(w, facts.id).length > 0);
    const copy = path.join(spec.artifactDir, 'fact-sheet.md');
    assert.deepEqual(fs.readFileSync(copy), fs.readFileSync(FACT_SHEET), 'the sheet copied byte for byte');

    const evs = ofTask(w, facts.id);
    assert.equal(evs.length, 1, JSON.stringify(evs));
    const ev = evs[0]!;
    assert.equal(ev.kind, 'handoff');
    if (ev.kind !== 'handoff') return;
    assert.equal(ev.outcome, 'done');
    assert.match(ev.summary, /fact sheet/);
    assert.equal(ev.citations.length, 1);
    assert.equal(ev.citations[0]!.header, 'The fact sheet: files, signatures, conventions and the test command');
    assert.deepEqual(ev.citations[0]!.citations.map((c) => [c.path, c.lines]),
      [[copy, [[1, lineCount(fs.readFileSync(FACT_SHEET, 'utf8'))]]]]);

    const rows = w.h.store.attempts.toolCalls(spec.attemptId);
    assert.deepEqual(rows.map((r) => [r.tool, r.verdict]), [['fleet_handoff', 'allow']], 'S8: one gate row');
    assert.equal(w.h.store.tasks.get(facts.id)?.state, 'done');
    await until('the handle to end', () => ended(handle));
    assert.deepEqual(w.backend.live(), []);
  });

  it('S2, S6: judge-tests answers its verdicts in order: send-back to tests, then accept (a gate commit)', async () => {
    const w = world();
    const cardRoot = await cardAt(w.h, 'judge-tests');
    const jt1 = latest(w.h.store, cardRoot, 'judge-tests');
    const tests1 = latest(w.h.store, cardRoot, 'tests');
    const h1 = await w.backend.launch(specFor(w, jt1, 'judge'));
    await until('the first verdict', () => ofTask(w, jt1.id).length > 0);
    const v1 = ofTask(w, jt1.id)[0]!;
    assert.equal(v1.kind, 'verdict');
    if (v1.kind !== 'verdict') return;
    assert.equal(v1.decision, 'send-back');
    assert.equal(v1.target, 'tests');
    assert.equal(v1.notes, 'Cover sub() with a negative result too.');
    assert.deepEqual(v1.citations, []);
    await until('the first handle to end', () => ended(h1));

    const tests2 = latest(w.h.store, cardRoot, 'tests');
    assert.notEqual(tests2.id, tests1.id, 'the send-back appended tests');
    await run(w.h, tests2.id);
    await w.h.engine.handle(handoff(tests2.id, 'done'));
    const jt2 = latest(w.h.store, cardRoot, 'judge-tests');
    assert.notEqual(jt2.id, jt1.id);
    await run(w.h, jt2.id);
    const spec2 = specFor(w, jt2, 'judge');
    // A restarted fleetd's backend: the answer comes from the pipeline's tasks, not a cursor in memory (S2).
    const fresh = new ScriptedBackend({
      configDir: w.configDir, dev: true, gate: w.gate, engine: w.h.engine, store: w.h.store, config: () => w.h.cfg, clock: w.h.clock,
    });
    const h2 = await fresh.launch(spec2);
    await until('the second verdict', () => ofTask(w, jt2.id).length > 0);
    const v2 = ofTask(w, jt2.id)[0]!;
    assert.equal(v2.kind === 'verdict' ? v2.decision : v2.kind, 'accept', 'S2: the second instance takes the second verdict');
    await until('implement after the gate commit', () => instances(w.h.store, cardRoot, 'implement').length === 1);

    assert.equal(w.h.ports.of('commitGate').length, 1, 'one gate commit, at the accept');
    assert.equal(w.h.store.pipelines.get(cardRoot)?.rounds.test, 1, 'rounds.test counts the one send-back');
    assert.deepEqual(w.h.store.attempts.toolCalls(spec2.attemptId).map((r) => [r.tool, r.verdict]), [['fleet_verdict', 'allow']]);
    await until('the second handle to end', () => ended(h2));
  });

  const bad: [string, Record<string, string>, RegExp][] = [
    ['no file for the type', {}, /judge\.json/],
    ['the node not listed', { 'judge.json': JSON.stringify({ 'judge-card': [{ verdict: { decision: 'accept', notes: '' } }] }) }, /judge\.json/],
    ['the list run out', { 'judge.json': JSON.stringify({ 'judge-tests': [] }) }, /judge\.json/],
    ['not JSON (G511 relies on the name)', { 'judge.json': '{ oops' }, /judge\.json/],
  ];
  for (const [name, files, re] of bad) {
    it(`S3: ${name}: launch rejects naming the file; nothing reaches the gate or the engine`, async () => {
      const w = world({ scripted: files });
      const cardRoot = await cardAt(w.h, 'judge-tests');
      const jt = latest(w.h.store, cardRoot, 'judge-tests');
      const spec = specFor(w, jt, 'judge');
      await assert.rejects(w.backend.launch(spec), re);
      await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual(ofTask(w, jt.id), []);
      assert.deepEqual(w.h.store.attempts.toolCalls(spec.attemptId), []);
      assert.deepEqual(w.backend.live(), []);
    });
  }

  for (const [name, file] of [['missing', 'nope.md'], ['outside scripted/', '../outside.md']] as const) {
    it(`S3: a cite file ${name} rejects the launch`, async () => {
      const step = { handoff: { outcome: 'done', summary: 's', cite: [{ header: 'the sheet', file }] } };
      const w = world({ scripted: { 'fact-gatherer.json': JSON.stringify({ facts: [step] }) } });
      fs.writeFileSync(path.join(w.configDir, 'outside.md'), 'outside\n');
      const cardRoot = await cardAt(w.h, 'facts');
      const facts = latest(w.h.store, cardRoot, 'facts');
      const spec = specFor(w, facts, 'fact-gatherer');
      await assert.rejects(w.backend.launch(spec), /fact-gatherer\.json|nope\.md|outside\.md/);
      assert.deepEqual(ofTask(w, facts.id), []);
      assert.deepEqual(fs.readdirSync(spec.artifactDir), [], 'nothing copied');
    });
  }

  it('S5: two cite files with one basename are copied to distinct paths (their layout under scripted/ kept)', async () => {
    const cite = [{ header: 'a', file: 'a/sheet.md' }, { header: 'b', file: 'b/sheet.md' }];
    const w = world({ scripted: { 'fact-gatherer.json': JSON.stringify({ facts: [{ handoff: { outcome: 'done', summary: 'two sheets', cite } }] }) } });
    for (const d of ['a', 'b']) {
      fs.mkdirSync(path.join(w.configDir, 'scripted', d));
      fs.writeFileSync(path.join(w.configDir, 'scripted', d, 'sheet.md'), `${d}1\n${d}2\n`);
    }
    const cardRoot = await cardAt(w.h, 'facts');
    const facts = latest(w.h.store, cardRoot, 'facts');
    const spec = specFor(w, facts, 'fact-gatherer');
    await w.backend.launch(spec);
    await until('the handoff', () => ofTask(w, facts.id).length > 0);
    const ev = ofTask(w, facts.id)[0]!;
    assert.equal(ev.kind, 'handoff', JSON.stringify(ev));
    if (ev.kind !== 'handoff') return;
    const paths = ev.citations.map((g) => g.citations[0]!.path);
    assert.deepEqual(paths, [path.join(spec.artifactDir, 'a', 'sheet.md'), path.join(spec.artifactDir, 'b', 'sheet.md')]);
    assert.deepEqual(paths.map((f) => fs.readFileSync(f, 'utf8')), ['a1\na2\n', 'b1\nb2\n']);
  });

  it('S7: an answer the gate denies fails the attempt harness (fleet_verdict at a produce node)', async () => {
    const step = { verdict: { decision: 'accept', notes: 'not a check' } };
    const w = world({ scripted: { 'fact-gatherer.json': JSON.stringify({ facts: [step] }) } });
    const cardRoot = await cardAt(w.h, 'facts');
    const facts = latest(w.h.store, cardRoot, 'facts');
    const spec = specFor(w, facts, 'fact-gatherer');
    const handle = await w.backend.launch(spec);
    await until('the failure', () => ofTask(w, facts.id).length > 0);
    const evs = ofTask(w, facts.id);
    assert.deepEqual(evs.map((e) => [e.kind, e.kind === 'attempt-failed' ? e.failure : null]), [['attempt-failed', 'harness']]);
    assert.deepEqual(w.h.store.attempts.toolCalls(spec.attemptId).map((r) => [r.tool, r.verdict]), [['fleet_verdict', 'deny']]);
    await until('the handle to end', () => ended(handle));
  });

  it('S8: stop() ends the handle with no handoff; cancel() ends it; hold and release change nothing', async () => {
    const w = world();
    const cardRoot = await cardAt(w.h, 'judge-tests');
    const jt = latest(w.h.store, cardRoot, 'judge-tests');
    const handle = await w.backend.launch(specFor(w, jt, 'judge'));
    await handle.hold({ keepLease: false });
    await handle.release();
    assert.notEqual(handle.state(), 'held');
    assert.deepEqual(await handle.stop({ handoff: 'model' }), {}, 'no handoff from a scripted answer');
    assert.equal(handle.state(), 'ended');
    assert.deepEqual(w.backend.live(), []);

    const w2 = world();
    const root2 = await cardAt(w2.h, 'facts');
    const h2 = await w2.backend.launch(specFor(w2, latest(w2.h.store, root2, 'facts'), 'fact-gatherer'));
    await h2.cancel();
    assert.equal(h2.state(), 'ended');
    assert.deepEqual(w2.backend.live(), []);
  });

  describe('S9 (3l): a scripted spec-revision with `revised`', () => {
    const SPEC_V2 = '# The spec, revised\n\nsub(a, b) only; mul is dropped.\n';
    const NOTES = { kind: 'reqs-change', text: 'mul is dropped from the scope' };
    const revisionWorld = (revised: boolean): W => world({
      scripted: {
        'judge.json': JSON.stringify({
          '@escalation': [{ verdict: { decision: 'spec-revision', notes: NOTES, ...(revised ? { revised: [{ header: 'The revised spec', file: 'spec-v2.md' }] } : {}) } }],
        }),
        'spec-v2.md': SPEC_V2,
      },
    });
    /** Card 1 of a two-card spec hands off blocked at implement; its judge rung (@escalation) runs. */
    async function rung(w: W): Promise<TaskRow> {
      const { cards: [c1] } = await specWithCards(w.h, ['card-1', 'card-2']);
      assert.ok(c1 !== undefined);
      await drain(w.h, { implement: [{ outcome: 'blocked' }] }, { defaults: true, only: (t) => t.root === c1 && t.node !== '@escalation' });
      const esc = one(w.h.store, c1, '@escalation');
      await run(w.h, esc.id);
      return w.h.store.tasks.get(esc.id)!;
    }

    it('S9: passes the gate; the engine gets the notes and `revised` citing the copy in the artifact dir', async () => {
      const w = revisionWorld(true);
      const esc = await rung(w);
      const spec = specFor(w, esc, 'judge');
      const handle = await w.backend.launch(spec);
      await until('the verdict', () => ofTask(w, esc.id).length > 0);
      const copy = path.join(spec.artifactDir, 'spec-v2.md');
      assert.equal(fs.readFileSync(copy, 'utf8'), SPEC_V2, 'the revised spec copied byte for byte');
      assert.deepEqual(w.h.store.attempts.toolCalls(spec.attemptId).map((r) => [r.tool, r.verdict]), [['fleet_verdict', 'allow']]);
      const ev = ofTask(w, esc.id)[0]!;
      assert.equal(ev.kind, 'verdict', JSON.stringify(ev));
      if (ev.kind !== 'verdict') return;
      assert.equal(ev.decision, 'spec-revision');
      assert.deepEqual(ev.notes, NOTES);
      assert.deepEqual(ev.revised?.map((g) => [g.header, g.citations.map((c) => [c.path, c.lines])]),
        [['The revised spec', [[copy, [[1, lineCount(SPEC_V2)]]]]]]);
      await until('the handle to end', () => ended(handle));
    });

    it('S9 control: the same requirements change without `revised` is denied by the gate; the attempt fails harness', async () => {
      const w = revisionWorld(false);
      const esc = await rung(w);
      const spec = specFor(w, esc, 'judge');
      await w.backend.launch(spec);
      await until('the failure', () => ofTask(w, esc.id).length > 0);
      assert.deepEqual(ofTask(w, esc.id).map((e) => [e.kind, e.kind === 'attempt-failed' ? e.failure : null]), [['attempt-failed', 'harness']]);
      const rows = w.h.store.attempts.toolCalls(spec.attemptId);
      assert.deepEqual(rows.map((r) => [r.tool, r.verdict, r.rule]), [['fleet_verdict', 'deny', 'gate.citations']]);
    });
  });
});
