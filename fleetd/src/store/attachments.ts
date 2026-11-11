// AttachmentRepo: attachments (STEP-1-PLAN.md §2.3; DESIGN §2 chat sessions and digest routing,
// G6 attachment expiry). The rules it implements are pinned in the header of
// test/store/attachments.test.ts.

import { randomUUID } from 'node:crypto';

import type { Store } from './store.ts';
import { fromBool, orNull, toBool, type Raw, row, rows } from './json.ts';
import type { AccountName, ProjectKey } from '../domain.ts';

export interface AttachmentRow {
  id: string; session_id: string; cwd: string; project: ProjectKey | null; account: AccountName;
  protocol: number; peer_uid: number; peer_pid: number;
  attached_at: number; last_poll_at: number; detached_at: number | null; expired_at: number | null;
  /** 4b: the chat receives fleet notices (orchestrator mode on, or /fleet notify on), as it last reported. */
  notices: boolean;
}

export interface NewAttachment {
  session_id: string; cwd: string; project: ProjectKey | null; account: AccountName;
  protocol: number; peer_uid: number; peer_pid: number;
  /** Absent: on (an older mod's attach, which knew no switch). */
  notices?: boolean;
}

function toAttachment(r: Raw): AttachmentRow {
  return {
    id: r.id as string,
    session_id: r.session_id as string,
    cwd: r.cwd as string,
    project: orNull<ProjectKey>(r.project),
    account: r.account as AccountName,
    protocol: r.protocol as number,
    peer_uid: r.peer_uid as number,
    peer_pid: r.peer_pid as number,
    attached_at: r.attached_at as number,
    last_poll_at: r.last_poll_at as number,
    detached_at: orNull<number>(r.detached_at),
    expired_at: orNull<number>(r.expired_at),
    notices: fromBool(r.notices),
  };
}

export class AttachmentRepo {
  readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  /** A fresh unique id; attached_at = last_poll_at = now. */
  attach(a: NewAttachment): string {
    const id = randomUUID();
    const at = this.store.clock.now();
    this.store.db.prepare(
      `INSERT INTO attachments (id, session_id, cwd, project, account, protocol, peer_uid,
         peer_pid, attached_at, last_poll_at, detached_at, expired_at, notices)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
    ).run(
      id, a.session_id, a.cwd, a.project ?? null, a.account, a.protocol,
      a.peer_uid, a.peer_pid, at, at, toBool(a.notices ?? true),
    );
    return id;
  }

  /** Whether the account has any attachment row, live or not, of this session id (a re-attach, not a new session). */
  hasSession(account: AccountName, session_id: string): boolean {
    return row(this.store.db, 'SELECT 1 AS x FROM attachments WHERE account = ? AND session_id = ? LIMIT 1', account, session_id) !== undefined;
  }

  /** 4b: the chat's notice state as it reports it; throws on an unknown attachment. */
  setNotices(id: string, on: boolean): void {
    const r = this.store.db.prepare('UPDATE attachments SET notices = ? WHERE id = ?').run(toBool(on), id);
    if (Number(r.changes) === 0) throw new Error(`setNotices: unknown attachment ${id}`);
  }

  /** detached_at = now; throws on an unknown attachment and on one already detached. */
  detach(id: string): void {
    const r = this.store.db.prepare('UPDATE attachments SET detached_at = ? WHERE id = ? AND detached_at IS NULL')
      .run(this.store.clock.now(), id);
    if (Number(r.changes) === 0) {
      const cur = row(this.store.db, 'SELECT id FROM attachments WHERE id = ?', id);
      if (!cur) throw new Error(`detach: unknown attachment ${id}`);
      throw new Error(`detach: attachment ${id} already detached`);
    }
  }

  /** last_poll_at = at; throws on an unknown attachment. */
  touch(id: string, at: number): void {
    const r = this.store.db.prepare('UPDATE attachments SET last_poll_at = ? WHERE id = ?').run(at, id);
    if (Number(r.changes) === 0) throw new Error(`touch: unknown attachment ${id}`);
  }

  get(id: string): AttachmentRow | undefined {
    const r = row(this.store.db, 'SELECT * FROM attachments WHERE id = ?', id);
    return r ? toAttachment(r) : undefined;
  }

  /** Mark expired_at = now on every live attachment with last_poll_at < now - maxSilenceMs; return exactly those ids. */
  expire(now: number, maxSilenceMs: number): string[] {
    return this.store.tx(() => {
      const ids = rows(this.store.db, 
        'SELECT id FROM attachments WHERE detached_at IS NULL AND expired_at IS NULL AND last_poll_at < ?',
        now - maxSilenceMs,
      ).map((r) => r.id as string);
      const upd = this.store.db.prepare('UPDATE attachments SET expired_at = ? WHERE id = ?');
      for (const id of ids) upd.run(now, id);
      return ids;
    });
  }

  /** The account's live attachment with the greatest attached_at (in that project when given); undefined when none. */
  newestLive(account: AccountName, project?: ProjectKey): AttachmentRow | undefined {
    const sql = project === undefined
      ? 'SELECT * FROM attachments WHERE account = ? AND detached_at IS NULL AND expired_at IS NULL ORDER BY attached_at DESC, id DESC LIMIT 1'
      : 'SELECT * FROM attachments WHERE account = ? AND project = ? AND detached_at IS NULL AND expired_at IS NULL ORDER BY attached_at DESC, id DESC LIMIT 1';
    const r = row(this.store.db, sql, account, ...(project === undefined ? [] : [project]));
    return r ? toAttachment(r) : undefined;
  }
}
