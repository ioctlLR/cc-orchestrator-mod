// unseen (STEP-4-PLAN.md §3 F2, §2.2; DESIGN §10 fleet_unseen, §2b Service; G62 as built in F4):
// the account's unseen items — issue completions and waits (the newest wait per issue) and
// parcels — as a page of at most 100. Reading marks nothing seen (DESIGN §10; owner, 2026-11-06):
// mark_seen does. The body is strict
// ({}); the handler acts for the attachment's account and returns the SeenRepo page as it is.
// The rules are pinned in the header of test/socket/unseen.test.ts.

import type { CallSpec } from '../protocol.ts';
import { attachmentAccount, strict } from './common.ts';
import { SeenRepo, type UnseenPage } from '../../store/seen.ts';
import type { HandlerDeps } from './index.ts';

export type UnseenRes = UnseenPage;

export function unseenCall(deps: Pick<HandlerDeps, 'store'>): CallSpec<Record<string, never>, UnseenRes> {
  return {
    name: 'unseen',
    acting: false,
    schema: strict({}),
    handler: (_req, ctx) => new SeenRepo(deps.store).peek(attachmentAccount(ctx)),
  };
}
