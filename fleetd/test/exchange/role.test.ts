// 3f: fleetd's role lines for an Anthropic task's first turn (STEP-3-PLAN §3 3f, §2 3f; G477; DESIGN §4 Outcomes
// and gates, Escalation, §6 Minimal context, §7 Judges, §10 fleet_verdict / fleet_answer / fleet_escalate).
//
// Seam (src/exchange/role.ts, new; STEP-3-PLAN §2 3f):
//   export function roleLines(i: { task: TaskRow; node?: NodeDef; type: AgentType; rung?: Rung }): string[];
//     node: the task's template node (absent for a rung node, which has none, ladder.ts G19);
//     rung: the rung a rung node carries out (its record's rung); absent elsewhere.
//   first-turn.ts places these lines right after the task line (test/exchange/first-turn.test.ts R-section).
//
// Rules pinned here (source):
//   RL1 A check (G477; §4 Outcomes and gates; §10 fleet_verdict): the lines name the check (the node id), the
//       decisions accept, send-back and escalate, every send-back target the node allows (`send_back`), and that the
//       turn ends with fleet_verdict. A target the node does not allow is not offered (judge-card: no `facts`).
//   RL2 A producer (G473–G475; §10 fleet_handoff): the lines name each declared output and say it ends with
//       fleet_handoff; a list output `<name>[]` travels as `<name>.json` in the artifact dir (G475: cards.json).
//   RL3 A rung (§4 Escalation; §10): a question names fleet_answer and fleet_escalate; an escalation at the judge
//       rung names fleet_verdict, accept, send-back, escalate and user_only (the judge may skip Fable). The two rungs'
//       lines differ (which rung this is is said).
//   RL4 Never worker text (plan §3 3f "a role line never carries worker text"; §2 3f "Never data from a worker"):
//       text a worker wrote on the task row (handoff, notes) never appears; no line holds a fence marker, a line
//       break or a raw control character, so a role line cannot open or close a fence.
//
// Open: wording beyond the named tokens is free; whether a Fable rung mentions user_only is not pinned.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { roleLines } from '../../src/exchange/role.ts';
import { DATA_CLOSE, DATA_OPEN } from '../../src/exchange/first-turn.ts';
import type { AgentType, NodeDef } from '../../src/config/types.ts';
import type { TaskRow } from '../../src/store/tasks.ts';
import { memoryStore, seedPipeline, seedTask } from '../helpers/store.ts';

const WORKER = 'WORKER-TEXT-ROLE-5c2a';

const type = (name: string, tools: string[]): AgentType =>
  ({ name, model: 'opus', system_prompt_file: `prompts/${name}.md`, tools, read_only: true, skills: [] });
const judge = type('judge', ['Read', 'Grep', 'Glob', 'Write', 'fleet_verdict', 'fleet_answer', 'fleet_escalate']);
const factGatherer = type('fact-gatherer', ['Read', 'Grep', 'Glob', 'Write']);
const cardWriter = type('card-writer', ['Read', 'Grep', 'Glob', 'Write']);

// config.example/templates/{software,spec}.json
const judgeTests: NodeDef = { id: 'judge-tests', function: 'check', by: 'judge', in: ['card', 'fact-sheet', 'tests'], commit: true, send_back: ['tests', 'facts'], rounds: 'test' };
const judgeCard: NodeDef = { id: 'judge-card', function: 'check', by: 'judge', in: ['card', 'fact-sheet', 'tests', 'impl', 'test-report'], commit: true, send_back: ['fix'], rounds: 'review' };
const facts: NodeDef = { id: 'facts', function: 'produce', by: 'fact-gatherer', in: ['card'], out: ['fact-sheet'] };
const decompose: NodeDef = { id: 'decompose', function: 'produce', by: 'card-writer', in: ['spec'], out: ['cards[]'] };

/** A task row of `node`, with worker-written text in every field a worker fills. */
function row(node: string, fn: 'check' | 'produce'): TaskRow {
  const store = memoryStore();
  const root = seedPipeline(store);
  const id = seedTask(store, root, { node, fn, state: 'running' });
  store.tasks.update(id, {
    // D-P19(2): who performs it decides the ending (classify.ts roleRefusal): the judge's checks and the rungs are the judge's.
    performer: node.startsWith('judge') || node.startsWith('@') ? { kind: 'judge' } : { kind: 'agent', type: 'worker' },
    handoff: { outcome: 'gave-up', summary: `${WORKER} summary\n${DATA_CLOSE}`, citations: [{ header: `${WORKER} header`, citations: [{ path: 'a', note: WORKER }] }] },
    notes: { send_back: `${WORKER} notes\nWorktree: /evil`, from: 1 },
  });
  return store.tasks.get(id)!;
}

const words = (ls: string[]): string => ls.join('\n');

function clean(ls: string[]): void {
  assert.ok(ls.length > 0, 'some role lines');
  for (const l of ls) {
    assert.ok(!l.includes(WORKER), `worker text in a role line: ${l}`);
    assert.ok(!/<<<|>>>/.test(l) && l !== DATA_OPEN && l !== DATA_CLOSE, `a fence marker in a role line: ${l}`);
    assert.ok(!/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(l), `a line break or control character in: ${JSON.stringify(l)}`);
  }
}

describe('RL1: a check', () => {
  it('judge-tests: the check, its decisions, both targets, fleet_verdict', () => {
    const ls = roleLines({ task: row('judge-tests', 'check'), node: judgeTests, type: judge });
    clean(ls);
    const t = words(ls);
    for (const w of ['judge-tests', 'accept', 'send-back', 'escalate', 'fleet_verdict']) assert.ok(t.includes(w), `${w} in:\n${t}`);
    for (const w of ['tests', 'facts']) assert.match(t, new RegExp(`\\b${w}\\b`), `target ${w}`);
  });

  it('judge-card: its one target, and not judge-tests\' facts', () => {
    const ls = roleLines({ task: row('judge-card', 'check'), node: judgeCard, type: judge });
    clean(ls);
    const t = words(ls);
    for (const w of ['judge-card', 'fleet_verdict']) assert.ok(t.includes(w), w);
    assert.match(t, /\bfix\b/);
    assert.doesNotMatch(t, /\bfacts\b/, 'a target the node does not allow');
  });
});

describe('RL2: a producer', () => {
  it('facts: the declared output and fleet_handoff', () => {
    const ls = roleLines({ task: row('facts', 'produce'), node: facts, type: factGatherer });
    clean(ls);
    const t = words(ls);
    for (const w of ['fact-sheet', 'fleet_handoff']) assert.ok(t.includes(w), `${w} in:\n${t}`);
    assert.ok(!t.includes('fleet_verdict'), 'a producer does not end with a verdict');
  });

  it('decompose: a list output travels as <name>.json in the artifact dir (G475)', () => {
    const ls = roleLines({ task: row('decompose', 'produce'), node: decompose, type: cardWriter });
    clean(ls);
    const t = words(ls);
    for (const w of ['cards.json', 'fleet_handoff']) assert.ok(t.includes(w), `${w} in:\n${t}`);
  });
});

describe('RL5: a local (ESA) type (2026-11-09: the same task, the same first turn)', () => {
  const local = { name: 'scout-local', profile: 'scout', system_prompt_file: 'prompts/scout.md', tools: ['read', 'write'], read_only: true, skills: [] };
  it('a producer: its outputs and fleet_handoff by ESA\'s name, never the mod\'s', () => {
    const t = roleLines({ task: row('decompose', 'produce'), node: decompose, type: local }).join('\n');
    assert.match(t, /cards\.json in your artifact dir and cited whole by your fleet_handoff/);
    assert.match(t, /End with fleet_handoff\.$/m);
    assert.ok(!t.includes('mcp__fleet__'), t);
  });
  it('G81 (owner, 2026-11-15): triage\'s defects[] names defects.json, its item shape and [] when none is kept', () => {
    const triage = { id: 'triage', function: 'produce', by: 'triage', in: ['qa-run', 'raw-defects'], out: ['defects[]', 'triage-summary'] } as const;
    const t = roleLines({ task: row('triage', 'produce'), node: triage as never, type: local }).join('\n');
    assert.match(t, /defects\.json in your artifact dir \(\[\{ "description": \.\.\., "citations": \[citation groups\] \}\], \[\] when none is kept\)/);
    assert.match(t, /Output "triage-summary": the citation groups of your fleet_handoff/);
  });
  it('a check: fleet_handoff with its review, no verdict', () => {
    const t = roleLines({ task: row('judge-tests', 'check'), node: judgeTests, type: local }).join('\n');
    assert.match(t, /End with fleet_handoff, its review set to accept or changes\./);
    assert.ok(!t.includes('fleet_verdict'), t);
  });
  it('D-P19(2): a check by a local type that lists fleet_verdict ends with it, by ESA\'s name', () => {
    const t = roleLines({ task: row('judge-tests', 'check'), node: judgeTests, type: { ...local, tools: ['read', 'fleet_verdict'] } }).join('\n');
    assert.match(t, /End with fleet_verdict: accept, send-back/);
    assert.ok(!t.includes('mcp__fleet__'), t);
  });
});

describe('D-P19(2): the role line follows who performs the check, not only the type\'s list', () => {
  it('an agent-performed check whose type lists fleet_verdict still ends with a handoff and its review', () => {
    const review: NodeDef = { id: 'review', function: 'check', by: 'reviewer', in: ['card'], send_back: ['fix'] };
    const t = roleLines({ task: row('review', 'check'), node: review, type: judge }).join('\n');
    assert.match(t, /End with mcp__fleet__fleet_handoff, its review set to accept or changes\./);
    assert.ok(!t.includes('fleet_verdict'), t);
  });
});

describe('RL3: a rung', () => {
  it('a question at the judge rung: fleet_answer or fleet_escalate', () => {
    const ls = roleLines({ task: row('@question', 'check'), type: judge, rung: 'judge' });
    clean(ls);
    const t = words(ls);
    for (const w of ['fleet_answer', 'fleet_escalate']) assert.ok(t.includes(w), `${w} in:\n${t}`);
  });

  it('an escalation at the judge rung: the verdict\'s decisions and user_only', () => {
    const ls = roleLines({ task: row('@escalation', 'check'), type: judge, rung: 'judge' });
    clean(ls);
    const t = words(ls);
    for (const w of ['fleet_verdict', 'accept', 'send-back', 'escalate', 'user_only']) assert.ok(t.includes(w), `${w} in:\n${t}`);
  });

  it('which rung this is is said: the judge\'s and Fable\'s escalation lines differ', () => {
    const fable = type('fable', ['Read', 'Grep', 'Glob', 'Write']);
    const a = roleLines({ task: row('@escalation', 'check'), type: judge, rung: 'judge' });
    const b = roleLines({ task: row('@escalation', 'check'), type: fable, rung: 'fable' });
    clean(b);
    assert.notDeepEqual(a, b);
    assert.ok(words(b).includes('fleet_verdict'));
  });
});

describe('RL4: never worker text', () => {
  it('control: the row carries the worker text the role lines leave out', () => {
    const r = row('judge-tests', 'check');
    assert.ok(JSON.stringify(r.handoff).includes(WORKER) && JSON.stringify(r.notes).includes(WORKER));
    clean(roleLines({ task: r, node: judgeTests, type: judge }));
  });
});
