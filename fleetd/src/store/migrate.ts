// Schema migrations for fleetd's SQLite store (STEP-1-PLAN.md §2.3, sub-item 3a).
// migrate() is idempotent: it turns on foreign keys, opens the db in WAL mode, and applies each
// schema version the database lacks (SCHEMA_V1, then SCHEMA_V2: STEP-2-PLAN §3 0b, then SCHEMA_V3:
// STEP-4-PLAN §3 F1, the wake queue and its floor, then SCHEMA_V4: F2, the seen cursor, then
// SCHEMA_V5: STEP-2-PLAN §3 2b, tasks.git_dir, G154, then SCHEMA_V6: 5b, attempt_ledger and
// tool_calls.call_id, G210, G211) in one transaction, recording the version in
// PRAGMA user_version. A version 1 database keeps its rows.

import type { DatabaseSync } from 'node:sqlite';

import {
  SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4, SCHEMA_V5, SCHEMA_V6, SCHEMA_V7, SCHEMA_V8, SCHEMA_V9, SCHEMA_V10, SCHEMA_V11, SCHEMA_V12,
} from './schema.sql.ts';

// SCHEMA_V7: 10a, tool_calls.rule. SCHEMA_V8: D-P8, drops issue_chats and attachments.kind/issue.
// SCHEMA_V9: step 5 items 8–9, issue_seen and issues.nonce. SCHEMA_V10: attempts.error.
// SCHEMA_V11: 4b, attachments.notices, pipelines.created_session, wakes.creator.
// SCHEMA_V12: anthropic_rate and anthropic_spend (2026-11-11).
/** The schema version this build of fleetd writes (PRAGMA user_version). */
export const SCHEMA_VERSION = 12;

/** The DDL that takes a database from version i to i + 1, by index. */
const STEPS: readonly string[] = [
  SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4, SCHEMA_V5, SCHEMA_V6, SCHEMA_V7, SCHEMA_V8, SCHEMA_V9, SCHEMA_V10, SCHEMA_V11, SCHEMA_V12,
];

/** A store written by a newer fleetd (STEP-7-PLAN 7b): refused before anything is written, so a rollback is safe. */
export class NewerSchemaError extends Error {
  readonly found: number;
  readonly supported: number;
  constructor(found: number, supported: number) {
    super(`store schema ${found} is newer than this fleetd's ${supported}`);
    this.name = 'NewerSchemaError';
    this.found = found;
    this.supported = supported;
  }
}

/** Current `PRAGMA user_version` of the database. */
function userVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number | null } | undefined;
  return Number(row?.user_version ?? 0);
}

/** Migrate `db` up to SCHEMA_VERSION. Safe to call on an open, migrated database. */
export function migrate(db: DatabaseSync): void {
  const found = userVersion(db);   // first: a newer store is refused before the WAL switch writes to it
  if (found > SCHEMA_VERSION) throw new NewerSchemaError(found, SCHEMA_VERSION);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA journal_mode = WAL;');        // ignored (stays memory) for :memory:

  if (userVersion(db) < SCHEMA_VERSION) {
    db.exec('BEGIN IMMEDIATE;');
    try {
      // Re-check under the write lock: another process may have migrated meanwhile.
      const from = userVersion(db);
      if (from < SCHEMA_VERSION) {
        for (let v = from; v < SCHEMA_VERSION; v++) db.exec(STEPS[v] as string);
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
      }
      db.exec('COMMIT;');
    } catch (err) {
      db.exec('ROLLBACK;');
      throw err;
    }
  }
}
