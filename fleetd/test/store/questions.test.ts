// QuestionRepo (STEP-1-PLAN.md §2.3 `questions` columns, named only; DESIGN §6 Questions
// (fleet_ask), §4 Escalation ladder, G19).
//
// Methods chosen:
//   create(q: { task, attempt?, question, citations: CitationGroup[], rung: Rung }): number
//       -- state 'open', raised_at = clock.now()
//   get(id): QuestionRow | undefined          -- citations and answer parsed
//   open(task?): QuestionRow[]                -- open questions, all or of one task, by id
//   setRung(id, rung): void                   -- the question climbs the ladder; throws unless open
//   answer(id, r: { answer: unknown; by: string }): void
//       -- state 'answered', answered_by, answered_at = now; throws unless open (answered once)
//   withdraw(id): void                        -- open → withdrawn; a no-op otherwise
// questions.task has no FK, so task ids here are plain numbers.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore } from '../helpers/store.ts';
import type { Store } from '../../src/store/store.ts';
import type { CitationGroup } from '../../src/domain.ts';

let clock: FakeClock;
let store: Store;

beforeEach(() => {
  clock = new FakeClock(T0);
  store = memoryStore(clock);
});
afterEach(() => store.close());

const CITES: CitationGroup[] = [{ header: 'the card says', citations: [{ path: 'card.md', lines: [[3, 5]] }] }];

function q(task = 1): number {
  return store.questions.create({ task, attempt: 1, question: 'which parser?', citations: CITES, rung: 'judge' });
}

describe('questions', () => {
  it('create then get', () => {
    clock.advance(1);
    const id = q();
    const row = store.questions.get(id);
    assert.ok(row);
    assert.equal(row.task, 1);
    assert.equal(row.attempt, 1);
    assert.equal(row.question, 'which parser?');
    assert.deepEqual(row.citations, CITES);
    assert.equal(row.rung, 'judge');
    assert.equal(row.state, 'open');
    assert.equal(row.raised_at, T0 + 1);
    assert.equal(row.answer, null);
    assert.equal(store.questions.get(999), undefined);
  });

  it('open lists open questions, all or of one task', () => {
    const a = q(1);
    const b = q(2);
    const c = q(1);
    store.questions.answer(c, { answer: { text: 'pest' }, by: 'judge' });
    const w = q(1);
    store.questions.withdraw(w);
    assert.deepEqual(store.questions.open().map((r: { id: number }) => r.id), [a, b]);
    assert.deepEqual(store.questions.open(1).map((r: { id: number }) => r.id), [a]);
  });

  it('setRung moves an open question up the ladder', () => {
    const id = q();
    store.questions.setRung(id, 'user');
    assert.equal(store.questions.get(id)?.rung, 'user');
  });

  it('answer records the answer once; answering again throws', () => {
    const id = q();
    clock.advance(9);
    store.questions.answer(id, { answer: { text: 'use pest' }, by: 'owner' });
    const row = store.questions.get(id);
    assert.equal(row?.state, 'answered');
    assert.deepEqual(row?.answer, { text: 'use pest' });
    assert.equal(row?.answered_by, 'owner');
    assert.equal(row?.answered_at, T0 + 9);
    assert.throws(() => store.questions.answer(id, { answer: 'x', by: 'judge' }));
    assert.throws(() => store.questions.setRung(id, 'fable'));
  });

  it('withdraw closes an open question; a withdrawn one cannot be answered; withdrawing an answered one is a no-op', () => {
    const w = q();
    store.questions.withdraw(w);
    assert.equal(store.questions.get(w)?.state, 'withdrawn');
    assert.throws(() => store.questions.answer(w, { answer: 'x', by: 'owner' }));

    const a = q();
    store.questions.answer(a, { answer: 'x', by: 'owner' });
    store.questions.withdraw(a);
    assert.equal(store.questions.get(a)?.state, 'answered');
  });
});
