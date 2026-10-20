// ArtifactRepo: the `artifacts` index, one row per artifact file a task holds (STEP-2-PLAN.md
// §3 0e; §6 G47; DESIGN §8 Storage). The rules are pinned in the header of
// test/store/artifacts.test.ts. Schema v1 has no unique index on (task, name), so put is a
// select-then-update-or-insert in one transaction, as IssueRepo.raise is; created_at is the
// clock at the latest put. Reached as `store.artifacts` (0b); the tests also build it directly.

import type { TaskId } from '../domain.ts';
import type { Store } from './store.ts';
import { type Raw, row, rows } from './json.ts';

export interface ArtifactRow {
  id: number;
  task: TaskId;
  name: string;
  path: string;
  kind: string;
  bytes: number;
  sha256: string;
  created_at: number;
}

/** What put takes: every column but id and created_at (the repo stamps created_at). */
export interface PutArtifact {
  task: TaskId;
  name: string;
  path: string;
  kind: string;
  bytes: number;
  sha256: string;
}

export class ArtifactRepo {
  readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  /** Insert or replace in place the (task, name) row; returns its id (the same id on a replace). */
  put(a: PutArtifact): number {
    return this.store.tx(() => {
      const at = this.store.clock.now();
      const existing = row(this.store.db, 'SELECT id FROM artifacts WHERE task = ? AND name = ?', a.task, a.name);
      if (existing) {
        const id = existing.id as number;
        this.store.db.prepare(
          'UPDATE artifacts SET path = ?, kind = ?, bytes = ?, sha256 = ?, created_at = ? WHERE id = ?',
        ).run(a.path, a.kind, a.bytes, a.sha256, at, id);
        return id;
      }
      const r = this.store.db.prepare(
        'INSERT INTO artifacts (task, name, path, kind, bytes, sha256, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(a.task, a.name, a.path, a.kind, a.bytes, a.sha256, at);
      return Number(r.lastInsertRowid);
    });
  }

  /** The (task, name) row, or undefined. */
  get(task: TaskId, name: string): ArtifactRow | undefined {
    const r = row(this.store.db, 'SELECT * FROM artifacts WHERE task = ? AND name = ?', task, name);
    return r ? toArtifact(r) : undefined;
  }

  /** The task's rows ordered by name; [] when none. */
  forTask(task: TaskId): ArtifactRow[] {
    return rows(this.store.db, 'SELECT * FROM artifacts WHERE task = ? ORDER BY name', task).map(toArtifact);
  }
}

function toArtifact(r: Raw): ArtifactRow {
  return {
    id: r.id as number,
    task: r.task as TaskId,
    name: r.name as string,
    path: r.path as string,
    kind: r.kind as string,
    bytes: r.bytes as number,
    sha256: r.sha256 as string,
    created_at: r.created_at as number,
  };
}
