// GrantRepo: grants (STEP-1-PLAN.md §2.3; DESIGN §0 grant = a type-scope approval, §6). The
// rules it implements are pinned in the header of test/store/grants.test.ts.

import type { Store } from './store.ts';
import { orNull, type Raw, row, rows } from './json.ts';
import type { AccountName } from '../domain.ts';

export interface GrantRow {
  id: number; agent_type: string; tool: string; scope_key: string; ask: number | null; created_by: AccountName;
  created_at: number; revoked_at: number | null; revoked_by: AccountName | null;
}

export interface NewGrant { agent_type: string; tool: string; scope_key: string; ask?: number; by: AccountName }

function toGrant(r: Raw): GrantRow {
  return {
    id: r.id as number,
    agent_type: r.agent_type as string,
    tool: r.tool as string,
    scope_key: r.scope_key as string,
    ask: orNull(r.ask),
    created_by: r.created_by as AccountName,
    created_at: r.created_at as number,
    revoked_at: orNull(r.revoked_at),
    revoked_by: orNull(r.revoked_by),
  };
}

export class GrantRepo {
  readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  /** created_by = by, created_at now. Returns the id. */
  add(g: NewGrant): number {
    const at = this.store.clock.now();
    const r = this.store.db.prepare(
      `INSERT INTO grants (agent_type, tool, scope_key, ask, created_by, created_at, revoked_at, revoked_by)
       VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)`,
    ).run(g.agent_type, g.tool, g.scope_key, g.ask ?? null, g.by, at);
    return Number(r.lastInsertRowid);
  }

  /** The row, revoked or not. */
  get(id: number): GrantRow | undefined {
    const r = row(this.store.db, 'SELECT * FROM grants WHERE id = ?', id);
    return r ? toGrant(r) : undefined;
  }

  /** The unrevoked grants ordered by id: that agent type's, or every type's when none is given. */
  active(agent_type?: string): GrantRow[] {
    return (agent_type === undefined
      ? rows(this.store.db, 'SELECT * FROM grants WHERE revoked_at IS NULL ORDER BY id')
      : rows(this.store.db, 'SELECT * FROM grants WHERE agent_type = ? AND revoked_at IS NULL ORDER BY id', agent_type)
    ).map(toGrant);
  }

  /** revoked_at = now, revoked_by = by; throws if already revoked (or unknown). */
  revoke(id: number, by: AccountName): void {
    this.store.tx(() => {
      const cur = row(this.store.db, 'SELECT revoked_at FROM grants WHERE id = ?', id);
      if (!cur) throw new Error(`revoke: unknown grant ${id}`);
      if (cur.revoked_at !== null) throw new Error(`revoke: grant ${id} is already revoked`);
      this.store.db.prepare('UPDATE grants SET revoked_at = ?, revoked_by = ? WHERE id = ?')
        .run(this.store.clock.now(), by, id);
    });
  }
}
