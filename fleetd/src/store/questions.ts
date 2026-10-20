// QuestionRepo: questions (STEP-1-PLAN.md §2.3; DESIGN §6 Questions (fleet_ask),
// §4 Escalation ladder, G19). The rules it implements are pinned in the header of
// test/store/questions.test.ts.

import type { Store } from './store.ts';
import { fromJson, orNull, toJson, type Raw, row, rows } from './json.ts';
import type { CitationGroup, Rung, TaskId } from '../domain.ts';

export type QuestionState = 'open' | 'answered' | 'withdrawn';

export interface QuestionRow {
  id: number; task: TaskId; attempt: number | null; question: string; citations: CitationGroup[]; rung: Rung;
  state: QuestionState; answer: unknown; answered_by: string | null; raised_at: number; answered_at: number | null;
}

export interface NewQuestion { task: TaskId; attempt?: number; question: string; citations: CitationGroup[]; rung: Rung }

function toQuestion(r: Raw): QuestionRow {
  return {
    id: r.id as number,
    task: r.task as number,
    attempt: orNull(r.attempt),
    question: r.question as string,
    citations: fromJson<CitationGroup[]>(r.citations) ?? [],
    rung: r.rung as Rung,
    state: r.state as QuestionState,
    answer: fromJson(r.answer),
    answered_by: orNull(r.answered_by),
    raised_at: r.raised_at as number,
    answered_at: orNull(r.answered_at),
  };
}

export class QuestionRepo {
  readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  /** state 'open', raised_at now. Returns the id. */
  create(q: NewQuestion): number {
    const r = this.store.db.prepare(
      `INSERT INTO questions (task, attempt, question, citations, rung, state, answer, answered_by,
         raised_at, answered_at)
       VALUES (?, ?, ?, ?, ?, 'open', NULL, NULL, ?, NULL)`,
    ).run(q.task, q.attempt ?? null, q.question, toJson(q.citations), q.rung, this.store.clock.now());
    return Number(r.lastInsertRowid);
  }

  get(id: number): QuestionRow | undefined {
    const r = row(this.store.db, 'SELECT * FROM questions WHERE id = ?', id);
    return r ? toQuestion(r) : undefined;
  }

  /** Open questions, all or of one task, by id. */
  open(task?: TaskId): QuestionRow[] {
    const sql = task !== undefined
      ? "SELECT * FROM questions WHERE state = 'open' AND task = ? ORDER BY id"
      : "SELECT * FROM questions WHERE state = 'open' ORDER BY id";
    return rows(this.store.db, sql, ...(task !== undefined ? [task] : [])).map(toQuestion);
  }

  /** The question climbs the ladder; throws unless open. */
  setRung(id: number, rung: Rung): void {
    const r = this.store.db.prepare("UPDATE questions SET rung = ? WHERE id = ? AND state = 'open'").run(rung, id);
    if (Number(r.changes) === 0) {
      const cur = row(this.store.db, 'SELECT state FROM questions WHERE id = ?', id);
      if (!cur) throw new Error(`setRung: unknown question ${id}`);
      throw new Error(`setRung: question ${id} is ${cur.state}, not open`);
    }
  }

  /** state 'answered', answer, answered_by, answered_at = now; throws unless open. */
  answer(id: number, r: { answer: unknown; by: string }): void {
    this.store.tx(() => {
      const cur = row(this.store.db, 'SELECT state FROM questions WHERE id = ?', id);
      if (!cur) throw new Error(`answer: unknown question ${id}`);
      if (cur.state !== 'open') throw new Error(`answer: question ${id} is ${cur.state}, not open`);
      this.store.db.prepare(
        'UPDATE questions SET state = \'answered\', answer = ?, answered_by = ?, answered_at = ? WHERE id = ?',
      ).run(toJson(r.answer), r.by, this.store.clock.now(), id);
    });
  }

  /** open -> withdrawn; a no-op otherwise. */
  withdraw(id: number): void {
    this.store.db.prepare("UPDATE questions SET state = 'withdrawn' WHERE id = ? AND state = 'open'").run(id);
  }
}
