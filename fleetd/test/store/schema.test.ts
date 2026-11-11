import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { migrate, SCHEMA_VERSION } from '../../src/store/migrate.ts';
import { SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4, SCHEMA_V5, SCHEMA_V6, SCHEMA_V7 } from '../../src/store/schema.sql.ts';
import { TASK_STATES } from '../../src/domain.ts';

type Row = Record<string, unknown>;

function all(db: DatabaseSync, sql: string, ...params: unknown[]): Row[] {
  return db.prepare(sql).all(...(params as never[])) as Row[];
}

function one(db: DatabaseSync, sql: string, ...params: unknown[]): Row | undefined {
  return db.prepare(sql).get(...(params as never[])) as Row | undefined;
}

function pragmaValue(db: DatabaseSync, pragma: string, key: string): unknown {
  return one(db, `PRAGMA ${pragma}`)?.[key];
}

function count(db: DatabaseSync, table: string): number {
  return Number(one(db, `SELECT COUNT(*) AS n FROM ${table}`)?.['n']);
}

/** Every table name present in sqlite_master. */
function tableNames(db: DatabaseSync): string[] {
  return all(db, "SELECT name FROM sqlite_master WHERE type = 'table'")
    .map((r) => String(r['name']));
}

/** True when some index on `table` covers exactly `cols`, in order. */
function hasIndex(db: DatabaseSync, table: string, cols: string[]): boolean {
  for (const idx of all(db, `PRAGMA index_list(${table})`)) {
    const info = all(db, `PRAGMA index_info(${String(idx['name'])})`)
      .sort((a, b) => Number(a['seqno']) - Number(b['seqno']))
      .map((r) => String(r['name']));
    if (info.length === cols.length && info.every((c, i) => c === cols[i])) return true;
  }
  return false;
}

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  migrate(db);
  return db;
}

function insertTask(db: DatabaseSync, id: number, root: number, state = 'queued'): void {
  db.prepare('INSERT INTO tasks (id, root, state) VALUES (?, ?, ?)').run(id, root, state);
}

function insertPipeline(db: DatabaseSync, root: number): void {
  db.prepare('INSERT INTO pipelines (root) VALUES (?)').run(root);
}

const CHECK_FAILED = /CHECK constraint failed/;
const FK_FAILED = /FOREIGN KEY constraint failed/;

// The schema listing in STEP-1-PLAN §2.3.
const TABLES = [
  'meta', 'accounts', 'projects', 'pipelines', 'tasks', 'task_deps', 'task_events',
  'attempts', 'sessions', 'snapshots', 'tool_calls', 'questions', 'asks', 'approvals',
  'grants', 'escalations', 'attachments', 'parcels', 'parcel_items', 'issues',
  'issue_events', 'artifacts', 'manifests', 'endpoint_state',
  'observations', 'model_stats', 'swaps', 'usage',
  'effects',   // STEP-2-PLAN §2.4 (0b, schema version 2)
  'wakes', 'wake_cursors', 'ff_requests',   // STEP-4-PLAN F1 (schema version 3)
  'seen_cursors',   // STEP-4-PLAN F2 (schema version 4)
  'attempt_ledger',   // STEP-2-PLAN 5b (schema version 6; test/esa/events.test.ts, G210)
];

// The Indexes line of §2.3, as (table, columns). Checked without index names.
const INDEXES: { table: string; cols: string[] }[] = [
  { table: 'tasks', cols: ['root'] },
  { table: 'tasks', cols: ['state'] },
  { table: 'task_deps', cols: ['dep'] },
  { table: 'attempts', cols: ['task'] },
  { table: 'sessions', cols: ['attempt'] },
  { table: 'tool_calls', cols: ['attempt'] },
  { table: 'task_events', cols: ['task'] },
  { table: 'asks', cols: ['state', 'routed_to'] },
  { table: 'attachments', cols: ['account', 'project', 'last_poll_at'] },
  { table: 'issues', cols: ['account', 'state'] },
  { table: 'observations', cols: ['endpoint', 'at'] },
  { table: 'tool_calls', cols: ['attempt', 'call_id'] },   // 5b (G211)
  { table: 'attempt_ledger', cols: ['attempt'] },          // 5b (G210)
];

describe('store schema migrations (3a)', () => {
  it('migrates a fresh database to the current version, with every table and index', () => {
    const db = freshDb();
    try {
      assert.equal(SCHEMA_VERSION, 12);   // 0b (STEP-2-PLAN §3): migration 2 adds effects; F1 (STEP-4-PLAN): 3 adds wakes; F2: 4 adds seen_cursors; 2b: 5 adds tasks.git_dir (G154); 5b: 6 adds attempt_ledger and tool_calls.call_id (G210, G211); 10a: 7 adds tool_calls.rule; D-P8: 8 drops issue_chats and attachments.kind/issue; step 5: 9 adds issue_seen and issues.nonce; 10 adds attempts.error; 4b: 11 adds attachments.notices, pipelines.created_session, wakes.creator; 12 adds anthropic_rate and anthropic_spend
      assert.equal(pragmaValue(db, 'user_version', 'user_version'), SCHEMA_VERSION);

      const present = new Set(tableNames(db));
      for (const t of TABLES) assert.ok(present.has(t), `missing table ${t}`);

      for (const { table, cols } of INDEXES) {
        assert.ok(
          hasIndex(db, table, cols),
          `missing index on ${table}(${cols.join(', ')})`,
        );
      }
    } finally {
      db.close();
    }
  });

  it('is idempotent: migrating twice is a no-op', () => {
    const db = new DatabaseSync(':memory:');
    try {
      migrate(db);
      const tablesAfterFirst = tableNames(db).length;

      assert.doesNotThrow(() => migrate(db));
      assert.equal(pragmaValue(db, 'user_version', 'user_version'), SCHEMA_VERSION);
      assert.equal(tableNames(db).length, tablesAfterFirst);
    } finally {
      db.close();
    }
  });

  it('takes a version 4 database with rows to version 5: tasks gain git_dir (NULL), the rows are kept (G154)', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec('PRAGMA foreign_keys = ON;');
      for (const step of [SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4]) db.exec(step);
      db.exec('PRAGMA user_version = 4;');
      db.prepare("INSERT INTO tasks (id, root, state, worktree, branch) VALUES (1, 1, 'running', '/w/1', 'fleet/1')").run();
      insertPipeline(db, 1);
      assert.ok(!all(db, 'PRAGMA table_info(tasks)').some((c) => c['name'] === 'git_dir'), 'harness: version 4 has no git_dir');
      migrate(db);
      assert.equal(pragmaValue(db, 'user_version', 'user_version'), SCHEMA_VERSION);
      assert.deepEqual({ ...one(db, 'SELECT id, root, state, worktree, branch, git_dir FROM tasks') }, {
        id: 1, root: 1, state: 'running', worktree: '/w/1', branch: 'fleet/1', git_dir: null,
      });
      assert.equal(count(db, 'pipelines'), 1);
      db.prepare("UPDATE tasks SET git_dir = '/c/worktrees/1' WHERE id = 1").run();
      assert.equal(one(db, 'SELECT git_dir FROM tasks')?.['git_dir'], '/c/worktrees/1');
    } finally {
      db.close();
    }
  });

  it('takes a version 5 database with rows to version 6: tool_calls gain call_id (NULL), attempt_ledger empty, the rows kept (5b)', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec('PRAGMA foreign_keys = ON;');
      for (const step of [SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4, SCHEMA_V5]) db.exec(step);
      db.exec('PRAGMA user_version = 5;');
      db.prepare("INSERT INTO attempts (id, task, n, state) VALUES (7, 1, 1, 'running')").run();
      const ins = db.prepare("INSERT INTO tool_calls (attempt, seq, tool, input, verdict, started_at) VALUES (7, ?, ?, '{}', 'allow', ?)");
      ins.run(1, 'read', 100);
      ins.run(2, 'bash', 200);
      assert.ok(!all(db, 'PRAGMA table_info(tool_calls)').some((c) => c['name'] === 'call_id'), 'harness: version 5 has no call_id');
      assert.ok(!tableNames(db).includes('attempt_ledger'), 'harness: version 5 has no ledger');
      migrate(db);
      assert.equal(pragmaValue(db, 'user_version', 'user_version'), SCHEMA_VERSION);
      assert.deepEqual(all(db, 'SELECT attempt, seq, tool, verdict, started_at, call_id FROM tool_calls ORDER BY seq').map((r) => ({ ...r })), [
        { attempt: 7, seq: 1, tool: 'read', verdict: 'allow', started_at: 100, call_id: null },
        { attempt: 7, seq: 2, tool: 'bash', verdict: 'allow', started_at: 200, call_id: null },
      ]);
      assert.equal(count(db, 'attempt_ledger'), 0);
      assert.equal(count(db, 'attempts'), 1);
      db.prepare("UPDATE tool_calls SET call_id = 'c-1' WHERE seq = 1").run();
      assert.equal(one(db, 'SELECT call_id FROM tool_calls WHERE seq = 1')?.['call_id'], 'c-1');
    } finally {
      db.close();
    }
  });

  it('takes a version 6 database with rows to version 7: tool_calls gain rule (NULL), the rows kept (10a)', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec('PRAGMA foreign_keys = ON;');
      for (const step of [SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4, SCHEMA_V5, SCHEMA_V6]) db.exec(step);
      db.exec('PRAGMA user_version = 6;');
      db.prepare("INSERT INTO attempts (id, task, n, state) VALUES (7, 1, 1, 'running')").run();
      const ins = db.prepare("INSERT INTO tool_calls (attempt, seq, tool, input, verdict, reason, started_at, call_id) VALUES (7, ?, ?, '{}', ?, ?, ?, ?)");
      ins.run(1, 'read', 'allow', null, 100, 'c-1');
      ins.run(2, 'bash', 'deny', 'no', 200, 'c-2');
      assert.ok(!all(db, 'PRAGMA table_info(tool_calls)').some((c) => c['name'] === 'rule'), 'harness: version 6 has no rule');
      migrate(db);
      assert.equal(pragmaValue(db, 'user_version', 'user_version'), SCHEMA_VERSION);
      assert.deepEqual(all(db, 'SELECT seq, tool, verdict, reason, started_at, call_id, rule FROM tool_calls ORDER BY seq').map((r) => ({ ...r })), [
        { seq: 1, tool: 'read', verdict: 'allow', reason: null, started_at: 100, call_id: 'c-1', rule: null },
        { seq: 2, tool: 'bash', verdict: 'deny', reason: 'no', started_at: 200, call_id: 'c-2', rule: null },
      ]);
      db.prepare("UPDATE tool_calls SET rule = 'git.denied' WHERE seq = 2").run();
      assert.equal(one(db, 'SELECT rule FROM tool_calls WHERE seq = 2')?.['rule'], 'git.denied');
    } finally {
      db.close();
    }
  });

  it('sets WAL journal mode for a file database', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetd-'));
    const file = path.join(dir, 'fleet.db');
    try {
      const db = new DatabaseSync(file);
      try {
        migrate(db);
        assert.equal(String(pragmaValue(db, 'journal_mode', 'journal_mode')).toLowerCase(), 'wal');
      } finally {
        db.close();
      }

      // Reopening keeps WAL.
      const reopened = new DatabaseSync(file);
      try {
        assert.equal(String(pragmaValue(reopened, 'journal_mode', 'journal_mode')).toLowerCase(), 'wal');
        assert.equal(pragmaValue(reopened, 'user_version', 'user_version'), SCHEMA_VERSION);
      } finally {
        reopened.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('accepts every task state of TASK_STATES and rejects an unknown one (CHECK)', () => {
    const db = freshDb();
    try {
      TASK_STATES.forEach((state, i) => {
        const id = i + 1;
        assert.doesNotThrow(() => insertTask(db, id, id, state), `state ${state} refused`);
      });
      assert.equal(count(db, 'tasks'), TASK_STATES.length);

      assert.throws(() => insertTask(db, 100, 100, 'bogus'), CHECK_FAILED);
      assert.equal(count(db, 'tasks'), TASK_STATES.length);
    } finally {
      db.close();
    }
  });

  it('accepts a known ask state and rejects an unknown one (CHECK)', () => {
    const db = freshDb();
    try {
      const insert = db.prepare('INSERT INTO asks (id, state) VALUES (?, ?)');
      assert.doesNotThrow(() => insert.run(1, 'pending'));
      assert.throws(() => insert.run(2, 'bogus'), CHECK_FAILED);
      assert.equal(count(db, 'asks'), 1);
    } finally {
      db.close();
    }
  });

  it('accepts ask scope once, task, type and NULL, and rejects an unknown one (CHECK)', () => {
    const db = freshDb();
    try {
      const insert = db.prepare('INSERT INTO asks (id, scope) VALUES (?, ?)');
      [['once', 1], ['task', 2], ['type', 3], [null, 4]].forEach(([scope, id]) => {
        assert.doesNotThrow(() => insert.run(id as number, scope as string | null), `scope ${scope} refused`);
      });
      assert.throws(() => insert.run(5, 'bogus'), CHECK_FAILED);
      assert.equal(count(db, 'asks'), 4);
    } finally {
      db.close();
    }
  });

  it('takes a version 7 database with rows to version 8: issue_chats and attachments.kind/issue go, the rows kept (D-P8)', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec('PRAGMA foreign_keys = ON;');
      for (const step of [SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4, SCHEMA_V5, SCHEMA_V6, SCHEMA_V7]) db.exec(step);
      db.exec('PRAGMA user_version = 7;');
      db.prepare("INSERT INTO attachments (id, session_id, account, kind, issue, attached_at) VALUES ('a-1', 's-1', 'owner', 'chat', NULL, 100), ('a-2', 's-2', 'second', 'issue', 7, 200)").run();
      assert.ok(all(db, 'PRAGMA table_info(attachments)').some((c) => c['name'] === 'kind'), 'harness: version 7 has kind');
      migrate(db);
      assert.equal(pragmaValue(db, 'user_version', 'user_version'), SCHEMA_VERSION);
      const cols = all(db, 'PRAGMA table_info(attachments)').map((c) => c['name']);
      assert.ok(!cols.includes('kind') && !cols.includes('issue'), `columns left: ${cols.join(',')}`);
      assert.equal(all(db, "SELECT name FROM sqlite_master WHERE name = 'issue_chats'").length, 0);
      assert.deepEqual(all(db, 'SELECT id, session_id, account, attached_at FROM attachments ORDER BY id').map((r) => ({ ...r })), [
        { id: 'a-1', session_id: 's-1', account: 'owner', attached_at: 100 },
        { id: 'a-2', session_id: 's-2', account: 'second', attached_at: 200 },
      ]);
    } finally {
      db.close();
    }
  });

  describe('foreign keys', () => {
    it('turns foreign_keys on', () => {
      const db = freshDb();
      try {
        assert.equal(Number(pragmaValue(db, 'foreign_keys', 'foreign_keys')), 1);
      } finally {
        db.close();
      }
    });

    it('checks tasks.root at COMMIT: a missing root is refused, a self root commits', () => {
      const db = freshDb();
      try {
        // A root naming a task that does not exist is refused at COMMIT.
        db.exec('BEGIN');
        insertTask(db, 10, 999);
        assert.throws(() => db.exec('COMMIT'), FK_FAILED);
        db.exec('ROLLBACK');   // a COMMIT refused on a deferred FK leaves the transaction open
        assert.equal(count(db, 'tasks'), 0);

        // A task whose root is its own id commits fine.
        db.exec('BEGIN');
        insertTask(db, 11, 11);
        assert.doesNotThrow(() => db.exec('COMMIT'));
        assert.equal(one(db, 'SELECT root FROM tasks WHERE id = 11')?.['root'], 11);
      } finally {
        db.close();
      }
    });

    it('checks pipelines.root at COMMIT: a pipeline before its root task commits, a missing root is refused', () => {
      const db = freshDb();
      try {
        // The pipeline row may precede its root task in the same transaction.
        db.exec('BEGIN');
        insertPipeline(db, 20);
        insertTask(db, 20, 20);
        assert.doesNotThrow(() => db.exec('COMMIT'));
        assert.equal(count(db, 'pipelines'), 1);

        // A pipeline whose root names no task is refused at COMMIT.
        db.exec('BEGIN');
        insertPipeline(db, 999);
        assert.throws(() => db.exec('COMMIT'), FK_FAILED);
        db.exec('ROLLBACK');
        assert.equal(count(db, 'pipelines'), 1);
        assert.equal(one(db, 'SELECT COUNT(*) AS n FROM pipelines WHERE root = 999')?.['n'], 0);
      } finally {
        db.close();
      }
    });
  });
});
