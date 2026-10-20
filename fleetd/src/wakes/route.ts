// Wake routing (STEP-4-PLAN §3 F1; DESIGN §2 chat sessions; G68, G102). Pure: no store, no clock.
// The rules are pinned in the header of test/wakes/route.test.ts. `live` is one account's live
// attachments; a function returns an attachment id, or undefined when the item must wait.
// Issue chats never receive a digest or a fast-forward (they hear about their one issue, §9).

import type { AttachmentRow } from '../store/attachments.ts';
import type { ProjectKey } from '../domain.ts';

export type RouteCandidate = Pick<AttachmentRow, 'id' | 'project' | 'kind' | 'attached_at'>;

/** The newest candidate: greatest attached_at, a tie to the greater id (AttachmentRepo.newestLive's order). */
function newest(cs: readonly RouteCandidate[]): string | undefined {
  let best: RouteCandidate | undefined;
  for (const c of cs) {
    if (!best || c.attached_at > best.attached_at || (c.attached_at === best.attached_at && c.id > best.id)) best = c;
  }
  return best?.id;
}

const chats = (live: readonly RouteCandidate[]) => live.filter((c) => c.kind === 'chat');

/** Where a digest of a pipeline in `project` (null: the pipeline has no project) goes. */
export function routeDigest(live: readonly RouteCandidate[], project: ProjectKey | null): string | undefined {
  const cs = chats(live);
  if (project !== null) {
    const inProject = newest(cs.filter((c) => c.project === project));
    if (inProject !== undefined) return inProject;
  }
  return newest(cs);
}

/** Where a fast-forward request for `project` goes: a chat in that project only. */
export function routeFf(live: readonly RouteCandidate[], project: ProjectKey): string | undefined {
  return newest(chats(live).filter((c) => c.project === project));
}
