// parcel_import (STEP-4-PLAN §3 F3, §2.2, G69, G105; DESIGN §3 Parcels): fleetd puts a parcel's
// git item and files on a parcel/<id> branch of the recipient's project clone, so work built from
// it runs on the recipient's account. The rules are pinned in the header of
// test/socket/parcel-import.test.ts; send, list and read (and the ParcelDeps / ParcelGit seams)
// are handlers/parcels.ts.
//
// Every refusal runs before any git, except the bundle's own (not a bundle, several heads, a tag
// head, missing prerequisites, an fsck failure, a tree already holding parcel-<id>/), which git
// finds. The branch ref is written last, so no refusal leaves one. Every git call runs on the
// clone with a 60 s timeout.

import { existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';

import type { ProjectKey } from '../../domain.ts';
import type { ParcelItemRow } from '../../store/parcels.ts';
import { log } from '../../util/log.ts';
import type { CallSpec } from '../protocol.ts';
import type { ParcelDeps } from './parcels.ts';
import {
  attachmentAccount, attachmentOf, badRequest, conflict, forbidden, guard, idSchema, notFound, strict,
} from './common.ts';

export interface ParcelImportReq { parcel: number; project?: ProjectKey }
export interface ParcelImportRes { branch: string }

const GIT_TIMEOUT_MS = 60_000;

/** A file item's name as a tree entry: what send accepts (a plain basename of at most 255 UTF-8 bytes, not '.', '..', '.git'). */
function plainName(name: string | null): name is string {
  return typeof name === 'string' && name.length > 0 && Buffer.byteLength(name, 'utf8') <= 255 && !/[/\0\n]/.test(name)
    && !['.', '..', '.git'].includes(name.toLowerCase());
}

export function parcelImportCall(deps: ParcelDeps): CallSpec<ParcelImportReq, ParcelImportRes> {
  /** Parcels with an import running: a second request for one is a 409 that runs no git. */
  const inFlight = new Set<number>();

  return {
    name: 'parcel_import',
    acting: false,
    schema: strict({ parcel: idSchema, project: z.string().min(1).optional() }),
    handler: (req, ctx) => guard(async () => {
      const account = attachmentAccount(ctx);
      const parcel = deps.store.parcels.get(req.parcel);
      if (!parcel) throw notFound(`parcel ${req.parcel}`);
      if (parcel.recipient !== account) throw forbidden(`parcel ${parcel.id} was sent to another account`);

      const key = req.project ?? attachmentOf(ctx).project;
      if (key === null || key === undefined) throw badRequest('project: none given and this chat maps to no project');
      const cfg = deps.config();
      const project = cfg.projects.get(key);
      if (!project) throw notFound(`project ${key}`);
      if (project.account !== account) throw forbidden(`project ${key} belongs to another account`);

      if (parcel.imported_at !== null) throw conflict(`parcel ${parcel.id} is already imported`);
      const files = parcel.items.filter((i) => i.kind === 'file');
      const gitItem = parcel.items.find((i) => i.kind === 'git');
      if (files.length === 0 && !gitItem) throw conflict(`parcel ${parcel.id} has no file or git item to import`);

      const clone = join(deps.projectsDir, key);
      if (!existsSync(clone) || !statSync(clone).isDirectory()) {
        throw conflict(`project ${key} has no clone yet: run fleet project add first`);
      }
      if (inFlight.has(parcel.id)) throw conflict(`parcel ${parcel.id} is being imported`);
      inFlight.add(parcel.id);
      try {
        const head = await buildBranch(deps, clone, parcel.id, files, gitItem, project.merge?.target);
        await run(deps, clone, ['update-ref', `refs/heads/parcel/${parcel.id}`, head]);
        deps.store.tx(() => {
          deps.store.parcels.markImported(parcel.id);
          const issue = deps.store.issues.open(account).find((i) => i.standalone_key === `parcel:${parcel.id}`);
          if (issue) deps.store.issues.resolve(issue.id);
        });
        return { branch: `parcel/${parcel.id}` };
      } finally {
        inFlight.delete(parcel.id);
      }
    }),
  };
}

function run(deps: ParcelDeps, clone: string, args: string[], o: { input?: string; okCodes?: number[] } = {}): Promise<{ stdout: string; code: number }> {
  return deps.git.run(clone, args, { ...o, timeoutMs: GIT_TIMEOUT_MS });
}

/** Git's refusal of the parcel's content: a 409 (the detail is logged, not answered). */
async function refusedBy<T>(what: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    log('warn', `parcel_import: ${what}`, { err: e });
    throw conflict(what);
  }
}

/** The commit the parcel's branch points at; nothing here writes a ref. */
async function buildBranch(
  deps: ParcelDeps, clone: string, id: number, files: ParcelItemRow[], gitItem: ParcelItemRow | undefined,
  target: string | undefined,
): Promise<string> {
  let base: string | null;
  if (gitItem) {
    const bundle = itemPath(deps, gitItem);
    const listed = await refusedBy('the git item is not a git bundle', () => run(deps, clone, ['bundle', 'list-heads', bundle]));
    const heads = listed.stdout.split('\n').filter((l) => l !== '').map((l) => {
      const sp = l.indexOf(' ');
      return { sha: l.slice(0, sp), ref: l.slice(sp + 1) };
    });
    if (heads.length !== 1) throw conflict(`the bundle has ${heads.length} heads; import takes exactly one branch`);
    const h = heads[0]!;
    if (!h.ref.startsWith('refs/heads/') || !/^[0-9a-f]{40,64}$/.test(h.sha)) {
      throw conflict(`the bundle's head ${h.ref} is not a branch`);
    }
    // The head goes into a refspec: a ':' would name a destination, a glob or '..' widen it.
    if (/[:*?[\\^~\s]/.test(h.ref) || h.ref.includes('..')) throw conflict("the bundle's head is not a valid branch name");
    // Objects only: no destination ref, no FETCH_HEAD, no tags; fsck on (G98, G105).
    await refusedBy('git refused the bundle (missing prerequisites or a failed object check)', () => run(deps, clone, [
      '-c', 'transfer.fsckObjects=true', '-c', 'fetch.fsckObjects=true',
      'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', bundle, h.ref,
    ]));
    base = (await refusedBy("the bundle's head is not a commit", () =>
      run(deps, clone, ['rev-parse', '--verify', '--end-of-options', `${h.sha}^{commit}`]))).stdout.trim();
  } else {
    base = null;
    if (target !== undefined) {
      const r = await run(deps, clone, ['rev-parse', '-q', '--verify', '--end-of-options', `refs/heads/${target}^{commit}`], { okCodes: [0, 1] });
      if (r.code === 0) base = r.stdout.trim();
    }
  }
  if (files.length === 0) return base!;   // a git item is present: base is its head

  const dir = `parcel-${id}`;
  if (base !== null) {
    const held = await run(deps, clone, ['ls-tree', '--name-only', '--end-of-options', base, '--', dir]);
    if (held.stdout.trim() !== '') throw conflict(`the branch already holds ${dir}/`);
  }
  let sub = '';
  for (const f of files) {
    if (!plainName(f.value)) throw conflict(`parcel ${id} has a file item with a bad name`);
    const blob = (await run(deps, clone, ['hash-object', '-w', '--no-filters', '--', itemPath(deps, f)])).stdout.trim();
    sub += `100644 blob ${blob}\t${f.value}\0`;
  }
  const subTree = (await run(deps, clone, ['mktree', '-z'], { input: sub })).stdout.trim();
  const baseEntries = base === null ? '' : (await run(deps, clone, ['ls-tree', '-z', '--end-of-options', base])).stdout;
  const tree = (await run(deps, clone, ['mktree', '-z'], { input: `${baseEntries}040000 tree ${subTree}\t${dir}\0` })).stdout.trim();
  const parents = base === null ? [] : ['-p', base];
  const n = files.length;
  return (await run(deps, clone, ['commit-tree', tree, ...parents, '-m', `parcel ${id}: ${n} file${n === 1 ? '' : 's'}`])).stdout.trim();
}

function itemPath(deps: ParcelDeps, item: ParcelItemRow): string {
  if (item.path === null) throw new Error(`parcel item ${item.id} has no path`);
  return resolve(deps.parcelsDir, item.path);
}

