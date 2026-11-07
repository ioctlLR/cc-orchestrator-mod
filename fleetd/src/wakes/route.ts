// Wake routing (STEP-4-PLAN §3 F1; DESIGN §2 chat sessions; G68, G102; 4b). Pure: no store, no clock.
// The rules are pinned in the header of test/wakes/route.test.ts. `live` is one account's live
// attachments; a function returns an attachment id, or undefined when the item must wait.

import type { AttachmentRow } from '../store/attachments.ts';
import type { ProjectKey } from '../domain.ts';

export type RouteCandidate = Pick<AttachmentRow, 'id' | 'project' | 'attached_at' | 'session_id' | 'notices'>;

/** The newest candidate: greatest attached_at, a tie to the greater id (AttachmentRepo.newestLive's order). */
function newest(cs: readonly RouteCandidate[]): string | undefined {
  let best: RouteCandidate | undefined;
  for (const c of cs) {
    if (!best || c.attached_at > best.attached_at || (c.attached_at === best.attached_at && c.id > best.id)) best = c;
  }
  return best?.id;
}

/**
 * Where a digest of a pipeline in `project` (null: the pipeline has no project) goes: the creating chat (`creator`, its
 * session id) while live, in any mode (4b); else only chats that receive fleet notices, in the project first.
 */
export function routeDigest(live: readonly RouteCandidate[], project: ProjectKey | null, creator: string | null = null): string | undefined {
  if (creator !== null) {
    const own = newest(live.filter((c) => c.session_id === creator));
    if (own !== undefined) return own;
  }
  const noticed = live.filter((c) => c.notices);
  if (project !== null) {
    const inProject = newest(noticed.filter((c) => c.project === project));
    if (inProject !== undefined) return inProject;
  }
  return newest(noticed);
}

/** Where a fast-forward request for `project` goes: a session in that project only, whatever its notices. */
export function routeFf(live: readonly RouteCandidate[], project: ProjectKey): string | undefined {
  return newest(live.filter((c) => c.project === project));
}
