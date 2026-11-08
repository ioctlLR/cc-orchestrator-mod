// project_add (2a rework, G133 ruling; DESIGN §2b Projects and "Git through fleetd"): `fleet project
// add`'s call. Acting (only an allowlisted uid), with git rights (the acting account is the engineer),
// and with no envelope: the CLI has no attachment. The server checks those three; the body's values
// are checked by projectCreate (src/git/project-create.ts), whose CallErrors are the answers.

import { z } from 'zod';

import { projectCreate, type ProjectCreateDeps, type ProjectCreateReq, type ProjectCreateRes } from '../../git/project-create.ts';
import type { CallSpec } from '../protocol.ts';

const schema = z.strictObject({
  source: z.string(),
  org: z.string(),
  repo: z.string(),
  account: z.string(),
  checkout: z.string(),
  object_format: z.string(),
  branch: z.string(),
  forge_remote: z.string().optional(),
  merge: z.unknown().optional(),   // checked against MergeSchema by projectCreate
});

export function projectAddCall(deps: ProjectCreateDeps): CallSpec<ProjectCreateReq, ProjectCreateRes> {
  return {
    name: 'project_add',
    acting: true,
    envelope: false,
    gitRights: true,
    schema: schema as z.ZodType<ProjectCreateReq>,
    handler: (req) => projectCreate(req, deps),
  };
}
