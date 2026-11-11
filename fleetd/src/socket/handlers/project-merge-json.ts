// project_merge_json (owner, 2026-11-11): `fleet project merge-json`'s call. Acting, with git rights and no envelope, as
// project_add: a merge.json names commands fleetd runs and hosts it opens, so only the engineer edits it.
//
// - The key must be a configured project (404 otherwise), so no path is built from an unknown name; no level of
//   `<config>/projects/<key>.merge.json` may resolve elsewhere (409).
// - get: the file's JSON (or the value at `field`), as on disk; a missing file or field answers `value` absent.
// - set / clear: `field` (dotted for a nested key, e.g. `deploy.hosts`) is set to `value` or removed, then the WHOLE
//   document is checked against MergeSchema (400 with its message, nothing written), so a required field cannot be
//   cleared and a project with no merge.json cannot get one a field at a time. Written 0640 by atomic rename; the
//   config watcher picks it up. Synchronous, so no other call of fleetd's one process lands between read and write.

import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

import { parseFile } from '../../config/schemas.ts';
import type { FleetConfig } from '../../config/types.ts';
import type { ProjectKey } from '../../domain.ts';
import { realPathProblem } from '../../git/clone-path.ts';
import { atomicWrite } from '../../util/atomic-write.ts';
import { CallError, type CallSpec } from '../protocol.ts';

const field = z.string().max(200).regex(/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/, 'a field is a key, or dotted keys')
  .refine((f) => !f.split('.').some((k) => k === '__proto__' || k === 'constructor' || k === 'prototype'), 'not a merge.json field');
const schema = z.discriminatedUnion('op', [
  z.strictObject({ key: z.string().min(1).max(400), op: z.literal('get'), field: field.optional() }),
  z.strictObject({ key: z.string().min(1).max(400), op: z.literal('set'), field, value: z.unknown() }),
  z.strictObject({ key: z.string().min(1).max(400), op: z.literal('clear'), field }),
]);

export type ProjectMergeJsonReq = z.infer<typeof schema>;
/** `value` absent: no merge.json, or no such field. */
export interface ProjectMergeJsonRes { key: ProjectKey; file: string; value?: unknown }
export interface ProjectMergeJsonDeps { configDir: string; config: () => FleetConfig }

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

export function projectMergeJson(req: ProjectMergeJsonReq, deps: ProjectMergeJsonDeps): ProjectMergeJsonRes {
  const key = req.key as ProjectKey;
  if (!deps.config().projects.has(key)) throw new CallError('not_found', `no project ${req.key} is configured`);
  const parts = key.split('/');
  const root = path.join(deps.configDir, 'projects');
  const rel = [...parts.slice(0, -1), `${parts.at(-1)}.merge.json`];
  const moved = realPathProblem(root, rel);
  if (moved !== undefined) throw new CallError('conflict', `project ${key}: ${moved}; left as it was`);
  const file = path.join(root, ...rel);

  let doc: unknown;
  try {
    doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      if (req.op === 'get' || !(error instanceof SyntaxError)) throw error;
      throw new CallError('bad_request', `${file} is not valid JSON (${error.message}); fix it by hand`);
    }
  }
  const path_ = req.field === undefined ? [] : req.field.split('.');

  if (req.op === 'get') {
    let v = doc;
    for (const k of path_) v = isObj(v) && Object.hasOwn(v, k) ? v[k] : undefined;
    return { key, file, ...(v === undefined ? {} : { value: v }) };
  }

  if (doc === undefined) {
    throw new CallError('bad_request', `project ${key} has no merge.json; fleet project add drafts a starter, or write ${file} whole`);
  }
  const next = structuredClone(doc);
  let at: unknown = next;
  for (const k of path_.slice(0, -1)) {
    if (!isObj(at)) break;
    if (!Object.hasOwn(at, k)) {
      if (req.op === 'clear') return { key, file };   // nothing to clear
      at[k] = {};
    }
    at = at[k];
  }
  if (!isObj(at)) throw new CallError('bad_request', `${req.field}: a parent of it is not an object`);
  const last = path_.at(-1)!;
  if (req.op === 'set') at[last] = req.value;
  else if (Object.hasOwn(at, last)) delete at[last];
  else return { key, file };

  const text = `${JSON.stringify(next, null, 2)}\n`;
  const r = parseFile('merge', text);
  if (!r.ok) throw new CallError('bad_request', `merge.json of ${key} would not be valid, so nothing was written: ${r.message}`);
  atomicWrite(file, text, 0o640);
  return { key, file, ...(req.op === 'set' ? { value: req.value } : {}) };
}

export function projectMergeJsonCall(deps: ProjectMergeJsonDeps): CallSpec<ProjectMergeJsonReq, ProjectMergeJsonRes> {
  return {
    name: 'project_merge_json',
    acting: true,
    envelope: false,
    gitRights: true,
    schema: schema as z.ZodType<ProjectMergeJsonReq>,
    handler: (req) => projectMergeJson(req, deps),
  };
}
