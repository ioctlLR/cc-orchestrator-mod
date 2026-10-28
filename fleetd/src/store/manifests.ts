// ManifestRepo: the `manifests` table (schema v1), one row per citation manifest fleetd delivers to a worker
// (STEP-2-PLAN §3 5b, 7a; DESIGN §8, §4a In, §6 Minimal context, §7). The rules are pinned in the header of
// test/store/manifests.test.ts (M1–M4). The rows are written by 7a (a first turn, a replacement's first turn) and
// later by item 4 (a judge call); the recorder attaches a session_start's new session to the attempt's rows that
// have none (S3). Constructed directly; not yet wired as `store.manifests`.

import type { CitationGroup, TaskId } from '../domain.ts';
import type { Store } from './store.ts';
import { type Raw, row, rows } from './json.ts';

export interface ManifestRow {
  id: number; task: TaskId; attempt: number; session: number | null; groups: CitationGroup[]; delivered_at: number;
}

export interface NewManifest { task: TaskId; attempt: number; session?: number | null; groups: CitationGroup[] }

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Groups are an array of { header: string, citations: array } whose citations each have a string path. */
function checkGroups(groups: unknown): void {
  if (!Array.isArray(groups)) throw new Error('manifest: groups must be an array');
  for (const [i, g] of groups.entries()) {
    if (!isRecord(g)) throw new Error(`manifest: group ${i} is not an object`);
    if (typeof g.header !== 'string') throw new Error(`manifest: group ${i} has no string header`);
    if (!Array.isArray(g.citations)) throw new Error(`manifest: group ${i} citations must be an array`);
    for (const [j, c] of g.citations.entries()) {
      if (!isRecord(c) || typeof c.path !== 'string') throw new Error(`manifest: group ${i} citation ${j} has no string path`);
    }
  }
}

function toManifest(r: Raw): ManifestRow {
  return {
    id: r.id as number,
    task: r.task as TaskId,
    attempt: r.attempt as number,
    session: (r.session ?? null) as number | null,
    groups: (typeof r.groups === 'string' ? JSON.parse(r.groups) : []) as CitationGroup[],
    delivered_at: r.delivered_at as number,
  };
}

export class ManifestRepo {
  readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  /** One delivery: delivered_at the clock. Throws (writing nothing) on an unknown attempt, another task's, a session not of the attempt, or malformed groups. */
  record(m: NewManifest): number {
    checkGroups(m.groups);
    return this.store.tx(() => {
      const a = row(this.store.db, 'SELECT task FROM attempts WHERE id = ?', m.attempt);
      if (!a) throw new Error(`manifest: unknown attempt ${m.attempt}`);
      if (a.task !== m.task) throw new Error(`manifest: attempt ${m.attempt} is of task ${String(a.task)}, not ${m.task}`);
      const session = m.session ?? null;
      if (session !== null) this.#sessionOf(m.attempt, session);
      const r = this.store.db.prepare('INSERT INTO manifests (task, attempt, session, groups, delivered_at) VALUES (?, ?, ?, ?, ?)')
        .run(m.task, m.attempt, session, JSON.stringify(m.groups), this.store.clock.now());
      return Number(r.lastInsertRowid);
    });
  }

  get(id: number): ManifestRow | undefined {
    const r = row(this.store.db, 'SELECT * FROM manifests WHERE id = ?', id);
    return r ? toManifest(r) : undefined;
  }

  forAttempt(attempt: number): ManifestRow[] {
    return rows(this.store.db, 'SELECT * FROM manifests WHERE attempt = ? ORDER BY id', attempt).map(toManifest);
  }

  forTask(task: TaskId): ManifestRow[] {
    return rows(this.store.db, 'SELECT * FROM manifests WHERE task = ? ORDER BY id', task).map(toManifest);
  }

  latest(task: TaskId): ManifestRow | undefined {
    const r = row(this.store.db, 'SELECT * FROM manifests WHERE task = ? ORDER BY id DESC LIMIT 1', task);
    return r ? toManifest(r) : undefined;
  }

  /** Set `session` on the attempt's rows that have none; returns how many. Throws for a session not of that attempt. */
  attachSession(attempt: number, session: number): number {
    return this.store.tx(() => {
      this.#sessionOf(attempt, session);
      const r = this.store.db.prepare('UPDATE manifests SET session = ? WHERE attempt = ? AND session IS NULL').run(session, attempt);
      return Number(r.changes);
    });
  }

  #sessionOf(attempt: number, session: number): void {
    const s = row(this.store.db, 'SELECT attempt FROM sessions WHERE id = ?', session);
    if (!s) throw new Error(`manifest: unknown session ${session}`);
    if (s.attempt !== attempt) throw new Error(`manifest: session ${session} is not of attempt ${attempt}`);
  }
}
