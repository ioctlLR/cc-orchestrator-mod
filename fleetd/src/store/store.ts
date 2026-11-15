// Store: the open SQLite connection, the clock, tx(), and one repository per area
// (STEP-1-PLAN.md §2.3, §3 3b; DESIGN §8). Tests: test/store/store.test.ts.
//
// tx() is BEGIN IMMEDIATE ... COMMIT, rolls back and rethrows on a throw, and a nested tx joins
// the outer one (a depth counter, not a savepoint): the inner fn's writes commit or roll back
// with the outermost transaction.

// Repository rules, one for all repos: a mutator given an id throws on an unknown id, and a
// once-only action (close, end, resolve, detach, revoke, answer, markImported, ...) throws the
// second time. The exceptions are the withdraw methods (asks, questions), which stay no-ops on
// a row that is no longer open. A read-then-write runs inside tx() or is one conditional
// statement, never a bare check followed by a write.

import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import { realClock, type Clock } from '../util/clock.ts';
import { migrate } from './migrate.ts';
import { TaskRepo } from './tasks.ts';
import { PipelineRepo } from './pipelines.ts';
import { AttemptRepo } from './attempts.ts';
import { AskRepo } from './asks.ts';
import { ApprovalRepo } from './approvals.ts';
import { QuestionRepo } from './questions.ts';
import { GrantRepo } from './grants.ts';
import { EscalationRepo } from './escalations.ts';
import { AttachmentRepo } from './attachments.ts';
import { IssueRepo } from './issues.ts';
import { EndpointRepo } from './endpoints.ts';
import { ParcelRepo } from './parcels.ts';
import { UsageRepo } from './usage.ts';
import { EffectRepo } from './effects.ts';
import { ArtifactRepo } from './artifacts.ts';
import { SnapshotRepo } from './snapshots.ts';

export class Store {
  readonly db: DatabaseSync;
  readonly clock: Clock;
  readonly tasks: TaskRepo;
  readonly pipelines: PipelineRepo;
  readonly attempts: AttemptRepo;
  readonly asks: AskRepo;
  readonly approvals: ApprovalRepo;
  readonly questions: QuestionRepo;
  readonly grants: GrantRepo;
  readonly escalations: EscalationRepo;
  readonly attachments: AttachmentRepo;
  readonly issues: IssueRepo;
  readonly endpoints: EndpointRepo;
  readonly parcels: ParcelRepo;
  readonly usage: UsageRepo;
  readonly effects: EffectRepo;
  readonly artifacts: ArtifactRepo;
  readonly snapshots: SnapshotRepo;
  private depth = 0;

  private constructor(db: DatabaseSync, clock: Clock) {
    this.db = db;
    this.clock = clock;
    this.tasks = new TaskRepo(this);
    this.pipelines = new PipelineRepo(this);
    this.attempts = new AttemptRepo(this);
    this.asks = new AskRepo(this);
    this.approvals = new ApprovalRepo(this);
    this.questions = new QuestionRepo(this);
    this.grants = new GrantRepo(this);
    this.escalations = new EscalationRepo(this);
    this.attachments = new AttachmentRepo(this);
    this.issues = new IssueRepo(this);
    this.endpoints = new EndpointRepo(this);
    this.parcels = new ParcelRepo(this);
    this.usage = new UsageRepo(this);
    this.effects = new EffectRepo(this);
    this.artifacts = new ArtifactRepo(this);
    this.snapshots = new SnapshotRepo(this);
  }

  /** Open (creating if needed) and migrate a database; a file db runs in WAL mode (migrate sets it). */
  static open(path: string | ':memory:', clock: Clock = realClock): Store {
    const db = new DatabaseSync(path);
    try {
      db.exec('PRAGMA busy_timeout = 5000;');
      migrate(db);
    } catch (err) {
      db.close();
      throw err;
    }
    return new Store(db, clock);
  }

  /** Run fn in one write transaction and return its value; a nested call just runs fn. */
  tx<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    this.db.exec('BEGIN IMMEDIATE;');
    this.depth = 1;
    let result: T;
    try {
      result = fn();
    } catch (err) {
      this.depth = 0;
      try { this.db.exec('ROLLBACK;'); } catch { /* the original error is the one to report */ }
      throw err;
    }
    this.depth = 0;
    try {
      this.db.exec('COMMIT;');   // a deferred FK violation (tasks.root) surfaces here
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch { /* already closed by the failed commit */ }
      throw err;
    }
    return result;
  }

  /**
   * This database's id: a random UUID made on first use and kept in `meta` (key `db_id`). Gate commits
   * carry it (`Fleet-Db`), so a re-issue matches only this database's commits (G44).
   */
  dbId(): string {
    this.db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('db_id', ?)").run(randomUUID());
    const r = this.db.prepare("SELECT value FROM meta WHERE key = 'db_id'").get() as { value: string };
    return r.value;
  }

  /** Whether `/fleet stop` is in force: kept in `meta` (key `stopped`), so a restart comes up stopped (G385, owner 2026-11-15). */
  stopped(): boolean {
    return this.db.prepare("SELECT 1 FROM meta WHERE key = 'stopped'").get() !== undefined;
  }

  setStopped(on: boolean): void {
    if (on) this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('stopped', '1')").run();
    else this.db.prepare("DELETE FROM meta WHERE key = 'stopped'").run();
  }

  close(): void {
    this.db.close();
  }
}
