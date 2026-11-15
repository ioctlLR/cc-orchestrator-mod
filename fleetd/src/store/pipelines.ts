// PipelineRepo: pipelines (STEP-1-PLAN.md §2.3; DESIGN §4 Record, G21). The rules it
// implements are pinned in the header of test/store/pipelines.test.ts.

import type { Store } from './store.ts';
import { fromBool, fromJson, orNull, toBool, toJson, type Raw, row, rows } from './json.ts';
import type { AccountName, RoundName, TaskId } from '../domain.ts';

export type PipelineState = 'open' | 'closed' | 'cancelled';
/** Round counters / limits, JSON in `rounds` and `round_limits`. */
export type Rounds = Record<RoundName, number>;

export interface PipelineRow {
  root: TaskId; template: string; template_def: unknown; account: AccountName; parent_task: TaskId | null;
  state: PipelineState; rounds: Rounds; round_limits: Rounds; last_gate_commit: string | null;
  implicit_parent: boolean; waiting_reapproval: boolean; stale_marked_at: number | null;
  created_at: number; closed_at: number | null;
}

export interface NewPipeline {
  root: TaskId; template: string; template_def: unknown; account: AccountName;
  parent_task?: TaskId; round_limits: Rounds; implicit_parent?: boolean;
  /** 4b: the creating chat's session id; absent, a child pipeline takes its parent pipeline's. Read by WakeRepo only. */
  created_session?: string;
}

function toPipeline(r: Raw): PipelineRow {
  return {
    root: r.root as number,
    template: r.template as string,
    template_def: fromJson(r.template_def),
    account: r.account as AccountName,
    parent_task: orNull(r.parent_task),
    state: r.state as PipelineState,
    rounds: fromJson<Rounds>(r.rounds) ?? { test: 0, review: 0, qa: 0 },
    round_limits: fromJson<Rounds>(r.round_limits) ?? { test: 0, review: 0, qa: 0 },
    last_gate_commit: orNull(r.last_gate_commit),
    implicit_parent: fromBool(r.implicit_parent),
    waiting_reapproval: fromBool(r.waiting_reapproval),
    stale_marked_at: orNull(r.stale_marked_at),
    created_at: r.created_at as number,
    closed_at: orNull(r.closed_at),
  };
}

export class PipelineRepo {
  readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  /** state 'open', rounds {test:0,review:0,qa:0}, waiting_reapproval false, created_at now. */
  create(p: NewPipeline): void {
    this.store.db.prepare(
      `INSERT INTO pipelines (root, template, template_def, account, parent_task, state, rounds,
         round_limits, last_gate_commit, implicit_parent, waiting_reapproval, stale_marked_at,
         created_at, closed_at, created_session)
       VALUES (?, ?, ?, ?, ?, 'open', ?, ?, NULL, ?, 0, NULL, ?, NULL,
         COALESCE(?, (SELECT pp.created_session FROM tasks t JOIN pipelines pp ON pp.root = t.root WHERE t.id = ?)))`,
    ).run(
      p.root, p.template, toJson(p.template_def), p.account, p.parent_task ?? null,
      toJson({ test: 0, review: 0, qa: 0 }), toJson(p.round_limits), toBool(p.implicit_parent),
      this.store.clock.now(), p.created_session ?? null, p.parent_task ?? null,
    );
  }

  get(root: TaskId): PipelineRow | undefined {
    const r = row(this.store.db, 'SELECT * FROM pipelines WHERE root = ?', root);
    return r ? toPipeline(r) : undefined;
  }

  /** Add one to that round's counter and return the new count. */
  bumpRound(root: TaskId, name: RoundName): number {
    return this.store.tx(() => {
      const p = this.get(root);
      if (!p) throw new Error(`bumpRound: unknown pipeline ${root}`);
      const rounds = { ...p.rounds, [name]: p.rounds[name] + 1 };
      this.store.db.prepare('UPDATE pipelines SET rounds = ? WHERE root = ?').run(toJson(rounds), root);
      return rounds[name];
    });
  }

  /** One more round of that kind allowed (owner, 2026-11-15: a rung's retry of a rounds-exhausted escalation). */
  grantRound(root: TaskId, name: RoundName): number {
    return this.store.tx(() => {
      const p = this.get(root);
      if (!p) throw new Error(`grantRound: unknown pipeline ${root}`);
      const limits = { ...p.round_limits, [name]: p.round_limits[name] + 1 };
      this.store.db.prepare('UPDATE pipelines SET round_limits = ? WHERE root = ?').run(toJson(limits), root);
      return limits[name];
    });
  }

  /** Every round counter back to 0 (§4 Revisions: a revised card's rounds are reset). */
  resetRounds(root: TaskId): void {
    const r = this.store.db.prepare('UPDATE pipelines SET rounds = ? WHERE root = ?').run(toJson({ test: 0, review: 0, qa: 0 }), root);
    if (Number(r.changes) === 0) throw new Error(`resetRounds: unknown pipeline ${root}`);
  }

  setLastGate(root: TaskId, commit: string): void {
    const r = this.store.db.prepare('UPDATE pipelines SET last_gate_commit = ? WHERE root = ?').run(commit, root);
    if (Number(r.changes) === 0) throw new Error(`setLastGate: unknown pipeline ${root}`);
  }

  setWaitingReapproval(root: TaskId, on: boolean): void {
    const r = this.store.db.prepare('UPDATE pipelines SET waiting_reapproval = ? WHERE root = ?').run(toBool(on), root);
    if (Number(r.changes) === 0) throw new Error(`setWaitingReapproval: unknown pipeline ${root}`);
  }

  /** stale_marked_at: the time 6d's stale pass marked it, or null to clear the mark (G246). */
  setStaleMarked(root: TaskId, at: number | null): void {
    const r = this.store.db.prepare('UPDATE pipelines SET stale_marked_at = ? WHERE root = ?').run(at, root);
    if (Number(r.changes) === 0) throw new Error(`setStaleMarked: unknown pipeline ${root}`);
  }

  /** Closed and cancelled pipelines, by root ascending (6d's retention and startup cleanup). */
  ended(): PipelineRow[] {
    return rows(this.store.db, "SELECT * FROM pipelines WHERE state IN ('closed', 'cancelled') ORDER BY root").map(toPipeline);
  }

  /** Set state and closed_at = now; throws unless the pipeline is open (a pipeline closes once). */
  close(root: TaskId, state: 'closed' | 'cancelled'): void {
    this.store.tx(() => {
      const cur = row(this.store.db, 'SELECT state FROM pipelines WHERE root = ?', root);
      if (!cur) throw new Error(`close: unknown pipeline ${root}`);
      if (cur.state !== 'open') throw new Error(`close: pipeline ${root} is ${cur.state}, not open`);
      this.store.db.prepare('UPDATE pipelines SET state = ?, closed_at = ? WHERE root = ?')
        .run(state, this.store.clock.now(), root);
    });
  }

  /** The pipelines spawned from one task (parent_task = task), by root ascending. */
  byParentTask(task: TaskId): PipelineRow[] {
    return rows(this.store.db, 'SELECT * FROM pipelines WHERE parent_task = ? ORDER BY root', task).map(toPipeline);
  }

  /** Open pipelines, by root ascending; of one account when given. */
  open(account?: AccountName): PipelineRow[] {
    const sql = account !== undefined
      ? 'SELECT * FROM pipelines WHERE state = \'open\' AND account = ? ORDER BY root'
      : 'SELECT * FROM pipelines WHERE state = \'open\' ORDER BY root';
    return rows(this.store.db, sql, ...(account !== undefined ? [account] : [])).map(toPipeline);
  }
}
