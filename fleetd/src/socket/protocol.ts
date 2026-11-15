// The socket's wire protocol (STEP-1-PLAN §2.6, G7, G9, G10; DESIGN §11 channel 1, §2b Service).
// HTTP/1.1 over fleetd's Unix socket, one `POST /v1/<call>` per call, JSON in and out. The rules
// the server applies are pinned in the header of test/socket/server.test.ts and protocol.test.ts.

import type { ZodType } from 'zod';

import type { AccountName, ProjectKey } from '../domain.ts';
import type { ConfigSource, ResolvedAccount } from '../config/types.ts';
import type { AttachmentRow } from '../store/attachments.ts';
import type { Store } from '../store/store.ts';
import type { Clock } from '../util/clock.ts';
import type { Renderer } from '../wakes/queue.ts';
import type { PeerCred } from './peer.ts';

// Type-only: protocol.ts never loads the native addon.
export type { PeerCred } from './peer.ts';

// 2 (2026-11-05, D-P8): attach lost `kind` with the issue chats; a protocol-1 mod is refused with the update message.
export const PROTOCOL = 2;
export const MIN_CLIENT_PROTOCOL = 2;

/** The request body cap, in bytes (G7). Exactly this many bytes pass. */
export const MAX_BODY_BYTES = 1024 * 1024;

export type ErrCode = 'protocol' | 'reattach' | 'forbidden_peer' | 'bad_request' | 'not_found' | 'conflict'
  | 'not_implemented' | 'internal' | 'too_large';

export const STATUS: Readonly<Record<ErrCode, number>> = Object.freeze({
  protocol: 426, reattach: 410, forbidden_peer: 403, bad_request: 400, not_found: 404, conflict: 409,
  not_implemented: 501, internal: 500, too_large: 413,
});

export type RefusalReason = 'fleet-uid' | 'not-an-account';

export type Ok<T> = { ok: true; data: T };
export type Err = {
  ok: false;
  error: { code: ErrCode; message: string; server_protocol?: number; reason?: RefusalReason };
};

/** Extra fields an error may carry next to code and message. */
export interface ErrExtra { server_protocol?: number; reason?: RefusalReason }

const MAX_MESSAGE = 300;

/** An error message as it goes on the wire: one line, bounded (the band shows it as is). */
export function oneLine(s: string): string {
  const t = s.replace(/[\r\n\t]+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return t.length > MAX_MESSAGE ? `${t.slice(0, MAX_MESSAGE - 1)}…` : (t || 'error');
}

/** A zod failure as a bad_request message. */
export function schemaMessage(issues: readonly { path: readonly PropertyKey[]; message: string }[]): string {
  return issues.map((i) => `${i.path.length ? i.path.map(String).join('.') : 'body'}: ${i.message}`).join('; ');
}

/** A handler's answerable failure: answered with its code, at the code's status, and its message. */
export class CallError extends Error {
  readonly code: ErrCode;
  readonly extra: ErrExtra;

  constructor(code: ErrCode, message: string, extra: ErrExtra = {}) {
    super(message);
    this.name = 'CallError';
    this.code = code;
    this.extra = extra;
  }
}

export interface AttachReq { session_id: string; cwd: string; account?: AccountName; protocol: number }
export interface AttachRes {
  attachment: string; project: ProjectKey | null;
  /** The mapped project's merge.json target; null with no project or no merge.json (G63). */
  project_target: string | null;
  protocol: number; poll_interval_ms: number;
}
export interface Envelope { attachment: string }   // every call but attach carries it (G7)

export interface HandlerCtx {
  /** The connection's credentials, read once at 'connection'. */
  peer: PeerCred;
  /** The envelope's live attachment (every call but attach). */
  attachment?: AttachmentRow;
  /** authorizePeer's account when it accepts the peer; undefined when it refuses one. */
  actingAccount?: AccountName;
}

export type Handler<Req, Res> = (req: Req, ctx: HandlerCtx) => Promise<Res> | Res;

export interface CallSpec<Req, Res> {
  name: string;
  schema: ZodType<Req>;
  /** §2b allowlisted: refused (403) to a peer authorizePeer refuses. */
  acting: boolean;
  /** false: the call carries no envelope (an acting call a CLI makes with no attachment: project_*, pause, resume, stop, gc). */
  envelope?: false;
  /** Only an account with git rights (`engineer: true`, DESIGN §2b "Git through fleetd") may make it; needs acting. */
  gitRights?: true;
  handler: Handler<Req, Res>;
}

/** The account's git rights (DESIGN §2b "Git through fleetd"; REMOTE-HELPER decision 2): the engineer's only. */
export function hasGitRights(account: ResolvedAccount | undefined): boolean {
  return account?.engineer === true;
}

/** What the built-in calls (attach, detach, poll_wakes) are made from. */
export interface BuiltinDeps {
  store: Store; config: ConfigSource; clock: Clock; fleetUid: number; dev: boolean;
  /** 3j: poll_wakes' renderer (wire.ts: the Digester's); absent, the plain one. */
  wakeRenderer?: Renderer;
}

/** A call the server registers itself (handlers/): a CallSpec plus where it sits in the check order. */
export interface BuiltinSpec<Req, Res> extends Omit<CallSpec<Req, Res>, 'envelope'> {
  /** false only for attach, which has no envelope. */
  envelope: boolean;
  /** Runs at the envelope's place in the check order (attach: its protocol, 426). Throws CallError. */
  precheck?: (body: Readonly<Record<string, unknown>>) => void;
}

/** The calls that act for a person (DESIGN §2b; key status G10; project_add, 2a). `git_stream` is an Upgrade route with the same checks (server.ts). */
export const ACTING_CALLS = ['approve', 'deny', 'grants', 'revoke', 'token', 'project_add', 'project_remove', 'project_merge_json', 'pause', 'resume', 'stop', 'gc'] as const;
export type ActingCall = typeof ACTING_CALLS[number];

/** Calls registered in step 1 but answered 501 until the build step named here implements them
 * (BUILD-PLAN's order: the token files are step 2; unseen is built, F2). The parcel calls
 * (parcel_send, parcel_list, parcel_read, parcel_import) are built (F3: handlers/parcels.ts,
 * handlers/parcel-import.ts) and left this table, as did result, guide and gc (8c:
 * handlers/{result,guide,gc}.ts) and pause, resume and stop (8b: handlers/{pause,resume,stop}.ts);
 * none of them is in buildCalls: main.ts registers them, the parcel calls with 2a's git runner as
 * import's ParcelGit, gc with 6d's Cleanup and pause/resume/stop with 8b's Scheduler, beside project_add. `token`
 * (4f's handler) left it in 4k, registered by wire.ts with the account's down state. Empty now; kept for later calls. */
export const LATER_CALLS: Readonly<Record<string, number>> = Object.freeze({});

export function isActingCall(name: string): boolean {
  return (ACTING_CALLS as readonly string[]).includes(name);
}

/**
 * The peer allowlist (DESIGN §2b Service, D-P5; G9). Only `peer.uid` is looked at. fleetd's own
 * uid is refused unless `dev` and an account resolves to it; otherwise the account whose resolved
 * uid equals the peer's; an account with no uid matches nothing.
 */
export function authorizePeer(peer: PeerCred, accounts: Iterable<ResolvedAccount>, fleetUid: number, dev: boolean):
  { ok: true; account: AccountName } | { ok: false; reason: RefusalReason } {
  let match: AccountName | undefined;
  for (const a of accounts) {
    if (typeof a.uid === 'number' && a.uid === peer.uid) { match = a.name; break; }
  }
  if (peer.uid === fleetUid) {
    return dev && match !== undefined ? { ok: true, account: match } : { ok: false, reason: 'fleet-uid' };
  }
  return match !== undefined ? { ok: true, account: match } : { ok: false, reason: 'not-an-account' };
}
