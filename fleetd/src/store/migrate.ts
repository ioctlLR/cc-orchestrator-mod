// Schema migrations for fleetd's SQLite store (STEP-1-PLAN.md §2.3, sub-item 3a).
// migrate() is idempotent: it turns on foreign keys, opens the db in WAL mode, and
// applies SCHEMA_V1 once, recording the version in PRAGMA user_version.

import type { DatabaseSync } from 'node:sqlite';

import { SCHEMA_V1 } from './schema.sql.ts';

/** The schema version this build of fleetd writes (PRAGMA user_version). */
export const SCHEMA_VERSION = 1;

/** Current `PRAGMA user_version` of the database. */
function userVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number | null } | undefined;
  return Number(row?.user_version ?? 0);
}

/** Migrate `db` up to SCHEMA_VERSION. Safe to call on an open, migrated database. */
export function migrate(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA journal_mode = WAL;');        // ignored (stays memory) for :memory:

  if (userVersion(db) < SCHEMA_VERSION) {
    db.exec('BEGIN IMMEDIATE;');
    try {
      // Re-check under the write lock: another process may have migrated meanwhile.
      if (userVersion(db) < SCHEMA_VERSION) {
        db.exec(SCHEMA_V1);
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
      }
      db.exec('COMMIT;');
    } catch (err) {
      db.exec('ROLLBACK;');
      throw err;
    }
  }
}
