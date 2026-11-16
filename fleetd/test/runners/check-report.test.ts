// check-report (runners/check-report.ts): the text a person reads at a user check. One spec pipeline at its merge
// approval with a spec.md, a clarification, one card (a judge's send-back then accept), one QA run with a triage
// summary, and a spec-branch commit that changes a bootstrap input and an executable-config file.

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { CheckReports, CHECK_REPORT } from '../../src/runners/check-report.ts';
import { artifactDir, DiskArtifacts } from '../../src/ports/artifacts.ts';
import type { TaskId } from '../../src/domain.ts';
import { BUILD_KEY, fixture, node, seedSpec, shims, SKIP, type Fx, type Shims } from './fixture-6d.ts';

let s: Shims;
before(() => { s = shims(); });
after(() => { /* shims() restores PATH itself */ });

function child(fx: Fx, parent: TaskId, template: string): TaskId {
  const root = fx.store.tasks.insert({ template, node: '@root', project: BUILD_KEY, max_attempts: 2, budget_active_ms: 1, created_by: 'test', state: 'running' });
  fx.store.pipelines.create({ root, template, template_def: { name: template, nodes: [] }, account: 'owner', parent_task: parent, round_limits: { test: 3, review: 3, qa: 2 } });
  return root;
}

describe('check-report', { skip: SKIP, timeout: 60_000 }, () => {
  it('a merge approval: spec text, clarification, card verdicts, QA triage, diff stat and dependency files', async () => {
    const fx = fixture(s, { keys: [BUILD_KEY] });
    const sp = await seedSpec(fx, BUILD_KEY, { work: { 'conf.txt': 'changed\n', 'package.json': '{}\n', '.envrc': 'x\n' }, approval: 'needs-approval' });
    fx.cfg.projects.get(BUILD_KEY)!.merge!.inputs = ['package.json'];
    fx.store.db.prepare("UPDATE tasks SET in_artifacts = '[\"spec\"]' WHERE id = ?").run(sp.approval.id);
    fx.store.tasks.update(sp.root, { notes: { clarifications: [{ text: 'dates are UTC', task: 1 }] } });

    const draft = node(fx, sp.root, 'draft', 'produce', { kind: 'agent', type: 'spec-writer' } as never, 'done');
    fx.store.db.prepare("UPDATE tasks SET out_artifacts = '[\"spec\"]' WHERE id = ?").run(draft.id);
    const dir = artifactDir(fx.p, draft.id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'spec.md'), 'Scope: the widget shows dates.\n');
    fx.store.tasks.update(draft.id, { handoff: { summary: 'Spec for dates.', citations: [
      { header: 'the spec', citations: [{ path: path.join(dir, 'spec.md') }] },
      { header: 'code', citations: [{ path: 'src/a.txt', note: 'the widget' }] }] } });

    const spawn = node(fx, sp.root, 'spawn-cards', 'spawn', null as never, 'done');
    const card = child(fx, spawn.id, 'software');
    const judge = node(fx, card, 'judge-card', 'check', { kind: 'judge' } as never, 'done');
    const a = fx.store.attempts.start({ task: judge.id, endpoint: 'anthropic', model: 'opus', account: 'owner', agent_type_def: {}, template_def: {} });
    fx.store.attempts.recordToolCall({ attempt: a, tool: 'mcp__fleet__fleet_verdict', input: { decision: 'send-back', notes: 'missing test' }, verdict: 'allow' });
    fx.store.attempts.recordToolCall({ attempt: a, tool: 'mcp__fleet__fleet_verdict', input: { decision: 'accept', notes: 'good' }, verdict: 'allow' });
    fx.store.attempts.recordToolCall({ attempt: a, tool: 'mcp__fleet__fleet_verdict', input: { decision: 'accept', notes: 'denied one' }, verdict: 'deny' });
    node(fx, card, 'integrate', 'act', { kind: 'script', name: 'integrate' }, 'done');

    const qaSpawn = node(fx, sp.root, 'spawn-qa', 'spawn', null as never, 'done');
    const qa = child(fx, qaSpawn.id, 'qa');
    node(fx, qa, 'ci', 'check', { kind: 'external', name: 'ci' }, 'done');
    const triage = node(fx, qa, 'triage', 'produce', { kind: 'agent', type: 'triage' } as never, 'done');
    fx.store.tasks.update(triage.id, { handoff: { summary: 'One flaky test, re-run passed.', citations: [] } });
    fx.store.db.prepare("UPDATE tasks SET out_artifacts = '[\"defects[]\"]' WHERE id = ?").run(triage.id);
    new DiskArtifacts({ store: fx.store, paths: fx.p }).writeArtifact(fx.store.tasks.get(triage.id)!, 'defects[]',
      [{ description: 'Empty input crashes the parser', citations: [{ header: 'the crash', citations: [{ path: 'src/a.txt' }] }] }]);

    // G81 and the round grants (owner, 2026-11-15): a dismissal of a QA run's kept defects, and extra rounds granted.
    fx.store.tasks.update(sp.root, { notes: { clarifications: [{ text: 'dates are UTC', task: 1 }, { text: 'acceptance 2 split', task: 2, spec_change: true, judge_confirmed: 9 }],
      // D-P7's trial record: the person's decisions at the spec approval, and one revision that did not ask.
      spec_approvals: [{ check: 3, decision: 'send-back', by: 'owner', notes: 'keep the flag name' }, { check: 4, decision: 'accept', by: 'owner' },
        { check: 5, decision: 'not-asked', reason: 'the revision keeps the requirements and done criteria: no re-approval' },
        { check: 6, decision: 'accept', by: 'owner', reapproval: true },
        { check: 9, decision: 'judge-requirements-changed', by: 'judge', notes: 'criterion 3' }],
      qa_dismissals: [{ qa: [qa], by: 'fable', rung: 'fable', reason: 'card 1 already fixed it', escalation: 7 },
        // Owner, 2026-11-15: a dismissal by label, under the QA run whose defect it names.
        { qa: [qa], by: 'owner', rung: 'user', reason: 'a flaky test', escalation: 8, defects: [{ label: 'D2', qa, description: 'clock test fails at midnight' }] }],
      round_grants: [{ round: 'qa', by: 'judge', escalation: 6 }] } });
    fx.store.tasks.update(card, { notes: { round_grants: [{ round: 'test', by: 'fable', escalation: 5 }] } });

    const artifacts = new DiskArtifacts({ store: fx.store, paths: fx.p });
    const text = await new CheckReports({ paths: fx.p, store: fx.store, config: () => fx.cfg, artifacts }).build(fx.store.tasks.get(sp.approval.id)!);
    for (const want of ['- acceptance 2 split (the spec was revised; a judge confirmed your requirements are kept)', '== Spec approval ==',
      '- sent back by owner: keep the flag name', '- accepted by owner', '- not asked: the revision keeps', '- re-approval: accepted by owner', '- a judge found the spec change does not keep your requirements, so it came to you: criterion 3',
      'Kept defects dismissed by fable: card 1 already fixed it', '   Dismissed by owner: a flaky test\n   - D2: clock test fails at midnight', '== Extra rounds granted on the spec pipeline ==',
      '- qa (granted by judge, escalation 6)', 'Extra round: test (granted by fable, escalation 5)']) {
      assert.ok(text.includes(want), `missing ${JSON.stringify(want)} in:\n${text}`);
    }
    for (const want of ['Merge approval for spec pipeline', 'into main', 'Spec for dates.', 'Scope: the widget shows dates.',
      '- src/a.txt: the widget', '- dates are UTC', 'Cards (1)', 'integrated', 'judge-card: send-back: missing test',
      'judge-card: accept: good', 'CI: done', 'Triage: One flaky test, re-run passed.', '- Empty input crashes the parser', 'conf.txt',
      'Bootstrap inputs changed: package.json', 'Executable config changed (runs in your tools once merged): .envrc']) {
      assert.ok(text.includes(want), `missing ${JSON.stringify(want)} in:\n${text}`);
    }
    assert.ok(!text.includes('denied one'), 'a denied verdict call is not reported');
    assert.ok(!text.trimStart().startsWith('{'), 'plain text, not JSON');
  });

  it('writeReport puts the text on the check task as its report artifact; a spec approval shows only its inputs', async () => {
    const fx = fixture(s, { keys: [BUILD_KEY] });
    const sp = await seedSpec(fx, BUILD_KEY, { approval: 'needs-approval' });
    const approve = node(fx, sp.root, 'approve', 'check', { kind: 'user' }, 'needs-approval', ['spec']);
    const artifacts = new DiskArtifacts({ store: fx.store, paths: fx.p });
    const r = new CheckReports({ paths: fx.p, store: fx.store, config: () => fx.cfg, artifacts });
    r.writeReport(approve);
    for (let i = 0; i < 50 && artifacts.readArtifact(approve, CHECK_REPORT) === undefined; i++) await new Promise((res) => setTimeout(res, 20));
    const text = artifacts.readArtifact(approve, CHECK_REPORT);
    assert.equal(typeof text, 'string');
    assert.match(text as string, /^Approval of approve in spec pipeline/);
    assert.match(text as string, /== spec ==\n\(nothing holds it\)/);
    assert.ok(!(text as string).includes('== Cards'));
  });

  it('a user rung: the escalated task, its reason and trigger; a question, its text', async () => {
    const fx = fixture(s, { keys: [BUILD_KEY] });
    const sp = await seedSpec(fx, BUILD_KEY, { approval: 'needs-approval' });
    const failed = node(fx, sp.root, 'land', 'act', { kind: 'script', name: 'land' }, 'escalated');
    fx.store.db.prepare('UPDATE tasks SET state_reason = ? WHERE id = ?').run('land failed: CI red', failed.id);
    const esc = fx.store.escalations.create({ task: failed.id, trigger: { kind: 'script-failed', node: 'land' }, rung: 'user' });
    const rungE = node(fx, sp.root, '@escalation', 'check', { kind: 'user' }, 'needs-approval');
    fx.store.tasks.update(rungE.id, { trigger: { escalation: esc } });
    const q = fx.store.questions.create({ task: failed.id, question: 'Which date format?', citations: [], rung: 'user' });
    const rungQ = node(fx, sp.root, '@question', 'check', { kind: 'user' }, 'needs-approval');
    fx.store.tasks.update(rungQ.id, { trigger: { question: q } });
    const r = new CheckReports({ paths: fx.p, store: fx.store, config: () => fx.cfg, artifacts: new DiskArtifacts({ store: fx.store, paths: fx.p }) });
    const e = await r.build(fx.store.tasks.get(rungE.id)!);
    for (const want of ['Escalation from land', 'Why: land failed: CI red', '- kind: script-failed']) assert.ok(e.includes(want), `missing ${want} in:\n${e}`);
    assert.ok(!e.includes('QA defect round'), 'outside a QA round, no dismissal is offered');
    assert.match(await r.build(fx.store.tasks.get(rungQ.id)!), /^Question from land .*\n\nWhich date format\?$/);

    // G81 (owner, 2026-11-15): from an open QA defect round, the report lists the kept defects the person may dismiss.
    const qaSpawn = node(fx, sp.root, 'spawn-qa', 'spawn', null as never, 'done');
    const qa = child(fx, qaSpawn.id, 'qa');
    const triage = node(fx, qa, 'triage', 'produce', { kind: 'agent', type: 'triage' } as never, 'done');
    fx.store.db.prepare("UPDATE tasks SET out_artifacts = '[\"defects[]\"]' WHERE id = ?").run(triage.id);
    fx.store.tasks.update(triage.id, { handoff: { summary: 'One crash kept.', citations: [] } });
    new DiskArtifacts({ store: fx.store, paths: fx.p }).writeArtifact(fx.store.tasks.get(triage.id)!, 'defects[]',
      [{ description: 'Empty input crashes the parser', citations: [{ header: 'the crash', citations: [{ path: 'src/a.txt' }] }] }]);
    fx.store.tasks.update(sp.root, { notes: { revision: { phase: 'cards', carry_snapshot: false, qa: [qa],
      defects: [{ label: 'D1', qa, description: 'Empty input crashes the parser' }, { label: 'D2', qa, description: 'Slow start' }],
      dismissed: [{ label: 'D2', by: 'fable', reason: 'out of scope' }] } } });
    const inRound = await r.build(fx.store.tasks.get(rungE.id)!);
    for (const want of ['This escalation comes from a QA defect round', 'dismiss kept defects', 'Triage: One crash kept.', '- Empty input crashes the parser',
      '   By label:\n   - D1: Empty input crashes the parser\n   - D2 (dismissed by fable: out of scope): Slow start']) {
      assert.ok(inRound.includes(want), `missing ${want} in:\n${inRound}`);
    }
  });
});
