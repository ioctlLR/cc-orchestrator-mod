// project_remove (owner, 2026-11-06 00:46; archive by default, 2026-11-08): `fleet project remove`'s call. Acting,
// with git rights and no envelope, as project_add; the work and its refusals are projectRemove's
// (src/git/project-remove.ts).

import { z } from 'zod';

import { projectRemove, type ProjectRemoveDeps, type ProjectRemoveReq, type ProjectRemoveRes } from '../../git/project-remove.ts';
import type { CallSpec } from '../protocol.ts';

const schema = z.strictObject({ key: z.string().min(1).max(400), purge: z.boolean().optional() });

export function projectRemoveCall(deps: ProjectRemoveDeps): CallSpec<ProjectRemoveReq, ProjectRemoveRes> {
  return {
    name: 'project_remove',
    acting: true,
    envelope: false,
    gitRights: true,
    schema: schema as z.ZodType<ProjectRemoveReq>,
    handler: (req) => projectRemove(req, deps),
  };
}
