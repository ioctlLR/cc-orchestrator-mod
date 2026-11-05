// Sub-item 5a: a local worker's questions (STEP-2-PLAN §2.2, §3 5a first bullet; DESIGN §2a X8, R1; §4a Out; §6
// Questions, Grey zone; STEP-1-PLAN G26; G37, G182; BUILD-STATUS "For 5a (0b review)"). The rig is
// test/esa/backend-rig.ts; 1c's B/P/E/N/Q rules are in the headers of backend.test.ts and backend-endings.test.ts.
//
// Seam: nothing new. Everything here is 1c's (askParentToGroups in src/esa/questions.ts, EsaBackend.deliverAnswer,
// buildDelegate's max_questions); this file pins the rules 5a's bullet adds on top of 1c's P4 and Q1–Q4, so it
// passes as soon as 1c does. The harness question (R15, G39), stop and replacement are in replace.test.ts.
//
// Rules pinned here:
//   A1 askParentToGroups (G37, G182): every flat citation lands in the one group headed QUESTION_HEADER ("The
//      question is about"), in order; "a-b" → [[a, b]] with whitespace around the numbers and the dash allowed;
//      a bare "a" → [[a, a]]; no lines → the whole file (no `lines` key); no `citations` or [] → no group at all.
//      Refused, with a reason naming the citation's number (and its path and the range, for a range): lines that are
//      not a string ("12-40", not 12 or [12, 40]), a range with anything else in it, a citation that is not an
//      object or has no path, `citations` not a list, and an empty question. Bounds are not checked here: a
//      reversed "3-1" converts to [[3, 1]] and is the gate's to refuse (A2).
//   A2 Then the gate's normal validation (§4a Out), through the policy hook: the converted groups go to the
//      citation validator with the gate's own context, so a range past the file's end, a reversed range and a path
//      outside the worktree are each denied with exactly the validator's reason, and no question reaches the
//      engine; the header passes policy.citation_header_words; an allowed question's citations are pinned at the
//      gate's rev. A question with no citations is denied exactly when the task's node declares outputs (G26 names
//      the question tools), and allowed otherwise.
//   A3 max_questions comes from the agent type (X8): the delegated spec carries the type's value, 0 kept (it turns
//      questions off), and none when the type sets none (ESA's default).
//   A4 A permission ask uses none of it (X8): a grey-zone call parks the task needs-approval with an asks row and
//      no questions row and no engine question.
//   A5 deliverAnswer dedupes on the outbox key ("For 5a (0b review)": the deliver-answer op carries no question
//      id and the answer's own transaction closes the question, so the key is the only handle): the effect's own
//      key re-issued (as resumeEffects would) sends nothing more; another key sends again; no key sends every time.
//
// Left open: ESA's own cap on ask_parent past max_questions (ESA refuses it inside the turn; fleetd sees no
// question); the 500-character question cap (ESA's, R19); options on a question (fleetd's question has none); a
// question asked while the attempt is stopping (the gate's stop rule denies it, 1c).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { askParentToGroups, QUESTION_HEADER } from '../../src/esa/questions.ts';
import { createCitationValidator } from '../../src/policy/citations.ts';
import type { CitationGroup } from '../../src/domain.ts';
import { fsTreeView } from '../helpers/tree-view.ts';
import { FILE, REV, launchTests, rig, settle } from './backend-rig.ts';

type Conv = ReturnType<typeof askParentToGroups>;
const groups = (c: Conv): CitationGroup[] => {
  assert.ok(c.ok, `converted, got ${JSON.stringify(c)}`);
  return c.groups;
};
const reason = (c: Conv): string => {
  assert.ok(!c.ok, `refused, got ${JSON.stringify(c)}`);
  return c.reason;
};

describe('askParentToGroups (A1)', () => {
  it('flat citations become one group headed "The question is about", in order', () => {
    assert.equal(QUESTION_HEADER, 'The question is about');
    const c = askParentToGroups({
      question: 'Which one?', citations: [{ path: 'src/a.ts', lines: '12-40' }, { path: 'src/b.ts' }, { path: 'c.md', lines: '7' }],
    });
    assert.deepEqual(groups(c), [{
      header: QUESTION_HEADER,
      citations: [{ path: 'src/a.ts', lines: [[12, 40]] }, { path: 'src/b.ts' }, { path: 'c.md', lines: [[7, 7]] }],
    }]);
    assert.ok(c.ok && c.question === 'Which one?');
  });

  it('whitespace around the numbers and the dash is allowed', () => {
    for (const lines of [' 12-40', '12 - 40', '12-40 ', ' 12 -40 ']) {
      assert.deepEqual(groups(askParentToGroups({ question: 'q', citations: [{ path: 'a', lines }] }))[0]!.citations[0]!.lines,
        [[12, 40]], JSON.stringify(lines));
    }
  });

  it('a whole-file citation carries no lines key', () => {
    const c = groups(askParentToGroups({ question: 'q', citations: [{ path: 'src/a.ts' }] }))[0]!.citations[0]!;
    assert.equal(Object.hasOwn(c, 'lines'), false);
  });

  it('no citations, or an empty list, is no group at all', () => {
    assert.deepEqual(groups(askParentToGroups({ question: 'q' })), []);
    assert.deepEqual(groups(askParentToGroups({ question: 'q', citations: [] })), []);
  });

  it('a reversed range converts as given: bounds are the gate\'s (A2)', () => {
    assert.deepEqual(groups(askParentToGroups({ question: 'q', citations: [{ path: 'a', lines: '3-1' }] }))[0]!.citations[0]!.lines, [[3, 1]]);
  });

  it('lines that are not a range string are refused, naming the citation, its path and the range', () => {
    const bad: unknown[] = [12, [12, 40], '12-', '-40', '12-40-50', '12..40', 'a-b', '', '12,40', '1e3'];
    for (const lines of bad) {
      const r = reason(askParentToGroups({ question: 'q', citations: [{ path: 'ok.ts' }, { path: 'src/x.ts', lines }] }));
      assert.match(r, /citation 2/, JSON.stringify(lines));
      assert.ok(r.includes('src/x.ts'), `names the path: ${r}`);
      assert.ok(r.includes(JSON.stringify(lines)), `names the range ${JSON.stringify(lines)}: ${r}`);
    }
  });

  it('a citation that is not an object, or has no path, is refused naming its number', () => {
    for (const c of ['src/a.ts', null, 7, [], { lines: '1-2' }, { path: '' }, { path: 3 }]) {
      assert.match(reason(askParentToGroups({ question: 'q', citations: [{ path: 'a' }, { path: 'b' }, c] })), /citation 3/, JSON.stringify(c));
    }
  });

  it('citations that are not a list, an empty question, or no object at all, are refused', () => {
    assert.match(reason(askParentToGroups({ question: 'q', citations: { path: 'a' } })), /citations/);
    for (const question of ['', '   ', undefined, 7]) {
      assert.match(reason(askParentToGroups({ question, citations: [] })), /question/, JSON.stringify(question));
    }
    for (const input of [null, 'Which?', [], 3]) assert.ok(!askParentToGroups(input).ok, JSON.stringify(input));
  });
});

describe('then the gate\'s normal validation (A2)', () => {
  /** What the gate's validator says about these groups for the rig's task (the gate's own context). */
  function validatorSays(r: ReturnType<typeof rig>, groups: CitationGroup[], required: boolean) {
    return createCitationValidator().validate(groups, {
      tree: fsTreeView(r.dirs.worktree, REV), artifactDir: r.dirs.artifacts, exchangeDir: r.dirs.exchange,
      headerWords: r.h.cfg.policy.citation_header_words, required,
    });
  }

  for (const [name, citations] of [
    ['a range past the file\'s end', [{ path: FILE, lines: '2-9' }]],
    ['a reversed range', [{ path: FILE, lines: '3-1' }]],
    ['a path outside the worktree', [{ path: '../outside.ts', lines: '1-2' }]],
    ['a file not in the tree', [{ path: 'src/missing.ts' }]],
  ] as const) {
    it(`${name}: denied with exactly the validator's reason; no question reaches the engine`, async () => {
      const r = rig();
      const l = await launchTests(r);
      const input = { question: 'Is this the place?', citations };
      const want = validatorSays(r, groups(askParentToGroups(input)), l.task.out_artifacts.length > 0);
      assert.ok(!want.ok, 'harness: the validator refuses these groups');
      const v = await r.esa.run(l.job, 'ask_parent', input);
      assert.deepEqual(v, { deny: true, reason: want.reason });
      await settle();
      assert.equal(r.h.store.questions.open(l.task.id).length, 0, 'no question row');
      assert.equal(r.handled.filter((e) => e.kind === 'question').length, 0);
    });
  }

  it('an allowed question: the header is within the word cap and its citations are pinned at the gate\'s rev', async () => {
    const r = rig();
    const l = await launchTests(r);
    assert.ok(QUESTION_HEADER.trim().split(/\s+/).length <= r.h.cfg.policy.citation_header_words, 'harness: the cap');
    assert.equal(await r.esa.run(l.job, 'ask_parent', { question: 'Cover line 2?', citations: [{ path: FILE, lines: '2' }] }), 'allow');
    const check = r.gate.checks.at(-1)?.result;
    assert.ok(check?.allow);
    assert.deepEqual(check.pinned, [{ header: QUESTION_HEADER, citations: [{ path: FILE, lines: [[2, 2]], rev: REV }] }]);
  });

  for (const declares of [true, false]) {
    it(`no citations on a task whose node ${declares ? 'declares' : 'declares no'} outputs: ${declares ? 'denied' : 'allowed'} (G26)`, async () => {
      const r = rig();
      const l = await launchTests(r);
      r.h.store.tasks.update(l.task.id, { out_artifacts: declares ? ['tests'] : [] });
      const v = await r.esa.run(l.job, 'ask_parent', { question: 'May I skip the fixture?' });
      if (!declares) {
        assert.equal(v, 'allow');
        return;
      }
      const want = validatorSays(r, [], true);
      assert.ok(!want.ok);
      assert.deepEqual(v, { deny: true, reason: want.reason });
    });
  }
});

describe('max_questions and permission asks (A3, A4)', () => {
  for (const [name, n] of [['3', 3], ['0, kept', 0], ['unset', undefined]] as const) {
    it(`A3: max_questions from the type (${name})`, async () => {
      const r = rig();
      const base = r.h.cfg.agents.get('test-writer')!;
      const { max_questions: _drop, ...rest } = base;
      const type = n === undefined ? rest : { ...rest, max_questions: n };
      const l = await launchTests(r, { type });
      assert.equal(l.delegated.spec.max_questions, n);
      assert.equal(Object.hasOwn(l.delegated.spec, 'max_questions') && l.delegated.spec.max_questions === undefined, false,
        'no undefined-valued key standing in for ESA\'s default');
    });
  }

  it('A4: a grey-zone call is an ask, not a question: an asks row, no questions row, no engine question', async () => {
    const r = rig();
    const grey = { ...r.h.cfg.agents.get('implementer')!, profile: 'flash' };
    const l = await launchTests(r, { type: grey });
    const c = r.esa.call(l.job, 'bash', { command: 'npm publish' }, 'c-grey');
    await settle();
    assert.equal(r.h.store.asks.pending().filter((a) => a.task === l.task.id).length, 1);
    assert.equal(r.h.store.tasks.get(l.task.id)?.state, 'needs-approval');
    assert.equal(r.h.store.questions.open(l.task.id).length, 0);
    assert.equal(r.handled.filter((e) => e.kind === 'question').length, 0);
    c.abort.abort(new Error('done with the test'));
    await c.verdict;
  });
});

describe('deliverAnswer dedupes on the outbox key (A5)', () => {
  const input = { question: 'Should the test cover the empty input?', citations: [{ path: FILE, lines: '1-2' }] };

  it('the effect\'s key re-issued sends nothing more; another key sends again; no key sends every time', async () => {
    const r = rig();
    r.h.ports.deliverAnswer = (t, a, key?: number) => r.backend.deliverAnswer(t, a, key);
    const l = await launchTests(r);
    assert.equal(await r.esa.run(l.job, 'ask_parent', input), 'allow');
    r.esa.ask(l.job, { id: 'q-1', text: input.question });
    await settle();
    const q = r.h.store.questions.open(l.task.id)[0];
    assert.ok(q, 'harness: the engine opened the question');
    await r.h.engine.handle({ kind: 'answer', question: q.id, answer: 'Yes.', by: 'judge' });
    await settle();
    const replies = () => r.esa.calls.filter((c) => c.m === 'reply');
    assert.deepEqual(replies(), [{ m: 'reply', id: l.job, text: 'Yes.' }]);

    const fx = r.h.store.db.prepare("SELECT id FROM effects WHERE op LIKE '%deliver-answer%' ORDER BY id").all() as { id: number }[];
    assert.equal(fx.length, 1, 'harness: one deliver-answer effect');
    const key = Number(fx[0]!.id);
    const task = r.h.store.tasks.get(l.task.id)!;
    r.backend.deliverAnswer(task, 'Yes.', key);   // resumeEffects' re-issue: same key
    r.backend.deliverAnswer(task, 'Yes.', key);
    await settle();
    assert.equal(replies().length, 1, 'the same key replies once');

    r.backend.deliverAnswer(task, 'Also the null input.', key + 1000);
    await settle();
    assert.equal(replies().length, 2, 'another key is another answer');

    r.backend.deliverAnswer(task, 'One more.');
    r.backend.deliverAnswer(task, 'One more.');
    await settle();
    assert.equal(replies().length, 4, 'with no key nothing is deduped');
  });
});
