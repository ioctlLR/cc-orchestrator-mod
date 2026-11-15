// The uplink's dispatcher (STEP-5-PLAN §4; DESIGN §11 channel 4). One frame from the Worker's Durable Object:
//   { id, channel: 'connector' | 'web', google_sub, call, body }  →  { id, ok: true, data } | { id, ok: false, error }
// Checks, in order: the frame's shape; the channel's allowlist (a call not on it is forbidden whatever it is); the
// account, from google_sub through account config (unknown: forbidden); then the call itself, through the socket
// server's route table (steps 7–9) or, for the uplink's own calls (issue, issue_open, issues, issue_link), the same runRoute.
// The ctx's attachment is in memory only, never stored: handlers read only its account and project.

import { z } from 'zod';

import type { FleetConfig } from '../config/types.ts';
import type { AccountName } from '../domain.ts';
import type { AttachmentRow } from '../store/attachments.ts';
import { routeOf, runRoute, type Route } from '../socket/server.ts';
import type { CallSpec, Err, HandlerCtx, Ok } from '../socket/protocol.ts';
import { fenceAnswer } from './fence.ts';
import { resolveProjectName, type ProjectInference } from './project.ts';

export type Channel = 'connector' | 'web';

/** Never on any channel (whatever the lists below say): token, gc, pause, resume, stop, project_add, project_remove, attach, detach, poll_wakes. */
export const NEVER: ReadonlySet<string> = new Set(['token', 'gc', 'pause', 'resume', 'stop', 'project_add', 'project_remove', 'attach', 'detach', 'poll_wakes', 'git_stream']);

/** Per channel (STEP-5-PLAN §4). approve and deny are the web app's only: the connector never approves. */
export const ALLOW: Readonly<Record<Channel, ReadonlySet<string>>> = {
  connector: new Set(['create_task', 'status', 'result', 'answer', 'cancel', 'retry', 'unseen', 'parcel_list', 'parcel_read', 'parcel_send', 'parcel_import', 'issue', 'mark_seen', 'upload_link', 'download_link']),
  // result: a merge approval opens its report first (DESIGN §9). Push subscriptions never come here (ruling S1).
  // status and cancel: the web app's fleet page (owner, 2026-11-10).
  web: new Set(['approve', 'deny', 'answer', 'mark_seen', 'issue_open', 'issues', 'issue_link', 'issue_dismiss', 'result', 'upload_done', 'status', 'cancel']),
};

/** On a list but built in a later item: answered not_implemented. */
const LATER: ReadonlySet<string> = new Set([]);

const FrameSchema = z.strictObject({
  id: z.union([z.string().min(1).max(100), z.number().int()]),
  channel: z.enum(['connector', 'web']),
  google_sub: z.string().min(1).max(255),
  call: z.string().regex(/^[a-z][a-z0-9_]*$/).max(64),
  body: z.record(z.string(), z.unknown()),
});

export type Reply = ({ id: string | number } & (Ok<unknown> | Err)) | undefined;

export interface DispatchDeps {
  config: () => FleetConfig;
  /** The socket server's dispatch (the route table, steps 7–9). */
  server: { dispatch(name: string, body: unknown, ctx: HandlerCtx): Promise<Ok<unknown> | Err> };
  /** The uplink's own calls (issue, issue_open, issues, issue_link): not on the Unix socket. */
  own: CallSpec<any, any>[];
  now: () => number;
  /** fleet_assign with no project on the connector channel (DESIGN §9); absent, such a call fails as before. */
  project?: Pick<ProjectInference, 'infer' | 'base' | 'keys'>;
}

const fail = (id: string | number, code: Err['error']['code'], message: string): Reply => ({ id, ok: false, error: { code, message } });

export function makeDispatcher(deps: DispatchDeps): (raw: unknown) => Promise<Reply> {
  const own = new Map<string, Route>(deps.own.map((c) => [c.name, routeOf(c)]));
  return async (raw) => {
    const f = FrameSchema.safeParse(raw);
    if (!f.success) {
      const id = (raw as { id?: unknown } | null)?.id;
      return typeof id === 'string' || typeof id === 'number' ? fail(id, 'bad_request', 'malformed uplink frame') : undefined;
    }
    const { id, channel, google_sub, call, body } = f.data;
    if (NEVER.has(call) || !ALLOW[channel].has(call)) return fail(id, 'forbidden_peer', `${call} is not allowed on the ${channel} channel`);
    const account = accountOf(deps.config(), google_sub);
    if (account === undefined) return fail(id, 'forbidden_peer', 'this Google account is not an account of this fleet');
    if (LATER.has(call)) return fail(id, 'not_implemented', `${call} is not implemented yet`);
    // A claude.ai chat has no repo (owner, 2026-11-15): the Worker sends no git item, and this holds if it ever did.
    if (channel === 'connector' && call === 'parcel_send' && Array.isArray(body.items) && body.items.some((i) => (i as { kind?: unknown } | null)?.kind === 'git')) {
      return fail(id, 'forbidden_peer', 'git items are not allowed on the connector channel');
    }
    const ctx: HandlerCtx = { peer: { pid: 0, uid: -1, gid: -1 }, attachment: uplinkAttachment(account, deps.now()), actingAccount: account };
    let picked: { project: string; base_ref: string; base_commit: string | null } | undefined;
    let args = body;
    // A short name from a phone (owner, 2026-11-06), for an assignment and an import (2026-11-15).
    if (channel === 'connector' && (call === 'create_task' || call === 'parcel_import') && typeof body.project === 'string' && deps.project !== undefined) {
      const r = resolveProjectName(deps.project.keys(account), body.project);
      if ('error' in r) return fail(id, 'bad_request', r.error);
      args = { ...body, project: r.key };
    }
    if (channel === 'connector' && call === 'parcel_import' && body.project === undefined && deps.project !== undefined) {
      const keys = deps.project.keys(account);
      return fail(id, 'bad_request', keys.length === 0 ? 'this account has no projects' : `which project should it go into? Name one of: ${keys.join(', ')}`);
    }
    if (channel === 'connector' && call === 'create_task' && body.project === undefined && deps.project !== undefined) {
      const key = await deps.project.infer(account, body.input);
      if (key === undefined) {
        const keys = deps.project.keys(account);
        return fail(id, 'bad_request', keys.length === 0 ? 'this account has no projects'
          : `which project is this for? Ask the person to name one of: ${keys.join(', ')}`);
      }
      const b = await deps.project.base(key);
      picked = { project: key, base_ref: b.ref, base_commit: b.commit ?? null };
      args = { ...body, project: key };
    }
    const route = own.get(call);
    const reply = route !== undefined ? await runRoute(route, args, ctx) : await deps.server.dispatch(call, args, ctx);
    if (!reply.ok || channel !== 'connector') return { id, ...reply };
    const data = picked !== undefined && typeof reply.data === 'object' && reply.data !== null ? { ...reply.data, ...picked } : reply.data;
    return { id, ok: true, data: fenceAnswer(data) };
  };
}

/** The one account with this subject; none when two claim it (refs.ts reports that as a config error). */
export function accountOf(cfg: FleetConfig, sub: string): AccountName | undefined {
  const hits = [...cfg.accounts.values()].filter((a) => a.google_sub === sub);
  return hits.length === 1 ? hits[0]!.name : undefined;
}

function uplinkAttachment(account: AccountName, at: number): AttachmentRow {
  return {
    id: 'uplink', session_id: 'uplink', cwd: '', project: null, account, protocol: 0, peer_uid: -1, peer_pid: 0,
    attached_at: at, last_poll_at: at, detached_at: null, expired_at: null, notices: false,
  };
}
