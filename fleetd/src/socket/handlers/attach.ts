// attach (STEP-1-PLAN §2.6, §3 6b; DESIGN §2 chat sessions, §11 channel 1; G6, G9, G33). The rules
// are pinned in the headers of test/socket/attach.test.ts and allowlist.test.ts; `account` optional
// and project_target (F4; G62, G63) in attach-account.test.ts's, whose check order this follows.

import { posix } from 'node:path';
import { z } from 'zod';

import type { ProjectKey } from '../../domain.ts';
import type { ProjectConfig } from '../../config/types.ts';
import {
  CallError, MIN_CLIENT_PROTOCOL, PROTOCOL, type AttachRes, type BuiltinDeps, type BuiltinSpec,
} from '../protocol.ts';

/** Normalized, with any trailing slash dropped (but `/` stays `/`). */
function norm(p: string): string {
  const n = posix.normalize(p);
  return n.length > 1 && n.endsWith('/') ? n.slice(0, -1) : n;
}

/**
 * The project whose checkout is the cwd or an ancestor of it on a component boundary; the longest
 * checkout wins when they nest. Lexical only: fleetd as `fleet` cannot stat the owner's tree
 * (DESIGN §2b), and checkouts are stored absolute and real (G33). A relative checkout is skipped.
 */
export function projectForCwd(cwd: string, projects: ReadonlyMap<ProjectKey, ProjectConfig>): ProjectKey | null {
  if (!posix.isAbsolute(cwd)) return null;
  const c = norm(cwd);
  let best: { key: ProjectKey; len: number } | null = null;
  for (const [key, p] of projects) {
    if (typeof p.checkout !== 'string' || !posix.isAbsolute(p.checkout)) continue;
    const co = norm(p.checkout);
    const under = co === '/' || c === co || c.startsWith(co + '/');
    if (under && (best === null || co.length > best.len)) best = { key, len: co.length };
  }
  return best?.key ?? null;
}

const KIND = /^(?:chat|issue:[1-9][0-9]{0,14})$/;

const attachSchema = z.object({
  session_id: z.string().min(1).max(256),
  cwd: z.string().max(4096)
    .refine((s) => posix.isAbsolute(s), 'cwd must be an absolute path')
    .refine((s) => !s.includes('\0'), 'cwd must not contain NUL'),
  account: z.string().min(1).max(256).optional(),
  kind: z.string().regex(KIND, "kind must be 'chat' or 'issue:<positive integer>'"),
  protocol: z.number().int(),
});

type AttachBody = z.infer<typeof attachSchema>;

/** 426 for an integer protocol outside [MIN_CLIENT_PROTOCOL, PROTOCOL], whatever else the body holds. */
function checkProtocol(body: Readonly<Record<string, unknown>>): void {
  const p = body.protocol;
  if (typeof p === 'number' && Number.isInteger(p) && (p < MIN_CLIENT_PROTOCOL || p > PROTOCOL)) {
    const range = MIN_CLIENT_PROTOCOL === PROTOCOL ? `${PROTOCOL}` : `${MIN_CLIENT_PROTOCOL}-${PROTOCOL}`;
    throw new CallError('protocol', `fleetd speaks protocol ${range}, this client ${p}: update the fleet mod or fleetd`,
      { server_protocol: PROTOCOL });
  }
}

export function attachCall(deps: BuiltinDeps): BuiltinSpec<AttachBody, AttachRes> {
  return {
    name: 'attach',
    acting: false,
    envelope: false,
    precheck: checkProtocol,
    schema: attachSchema,
    handler: (req, ctx) => {
      const cfg = deps.config.current();
      const fleet = ctx.peer.uid === deps.fleetUid;
      // Rule 5 first: a uid that is neither an account nor fleetd's, whatever the body names.
      if (!fleet && ctx.actingAccount === undefined) {
        throw new CallError('forbidden_peer', 'this uid is not an account of this fleet', { reason: 'not-an-account' });
      }
      // A given account (G9, unchanged): fleetd's uid may attach for anyone (issue chats); an
      // account's uid only for its own account. Checked before any issue lookup.
      if (req.account !== undefined) {
        if (!cfg.accounts.has(req.account)) throw new CallError('bad_request', 'account: not a configured account');
        if (!fleet && ctx.actingAccount !== req.account) {
          throw new CallError('forbidden_peer', 'this uid may attach only for its own account');
        }
      }
      const issue = req.kind === 'chat' ? undefined : Number(req.kind.slice('issue:'.length));
      let account = req.account;
      if (issue !== undefined) {
        const row = deps.store.issues.get(issue);
        if (row !== undefined) {
          // Rule 1: an in-store issue fixes the account, whoever the peer is (a configured one only).
          if (!cfg.accounts.has(row.account)) {
            throw new CallError('bad_request', `issue: its account ${row.account} is not configured`);
          }
          if (req.account !== undefined && req.account !== row.account) {
            throw new CallError('forbidden_peer', "account: not the issue's account");
          }
          if (!fleet && ctx.actingAccount !== row.account) {
            throw new CallError('forbidden_peer', "this uid may attach only to its own account's issues");
          }
          account = row.account;
        } else if (!fleet) {
          // Rule 2: only fleetd's uid may name an issue the store does not have.
          throw new CallError('bad_request', `issue: no issue ${issue}`);
        }
      }
      // Rule 3: a chat with no account acts for the peer's own account (fleetd's uid only under --dev).
      if (account === undefined && issue === undefined) account = ctx.actingAccount;
      // Rule 4: nothing resolved it.
      if (account === undefined) throw new CallError('bad_request', 'account: required (nothing resolves it for this peer)');
      const project = projectForCwd(req.cwd, cfg.projects);
      const project_target = project === null ? null : cfg.projects.get(project)?.merge?.target ?? null;
      const attachment = deps.store.attachments.attach({
        session_id: req.session_id, cwd: req.cwd, project, account,
        kind: issue === undefined ? 'chat' : 'issue', ...(issue === undefined ? {} : { issue }),
        protocol: req.protocol, peer_uid: ctx.peer.uid, peer_pid: ctx.peer.pid,
      });
      return { attachment, project, project_target, protocol: PROTOCOL, poll_interval_ms: cfg.policy.poll_interval_ms };
    },
  };
}
