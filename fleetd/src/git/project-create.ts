// project-create: fleetd's side of `fleet project add` (2a rework, G133 ruling; DESIGN §2b Projects and
// "Git through fleetd"; REMOTE-HELPER-2026-10-20 "Clone config"; G98, G129 and G134 gone). Run by
// fleetd, as itself, for the `project_add` call (socket/handlers/project-add.ts).
//
// It creates the bare clone `<projects>/<key>` (`git init --bare --template= --object-format=<f>
// --initial-branch=<b>`, no `--shared`; every dir it creates 0700, whatever the umask) and sets
// `receive.denyNonFastforwards=true` in its config and `* !merge` in its `info/attributes` (G335,
// worktrees.ts ensureMergeAttributes; a kept clone gets it at its next worktree ensure), then writes `<config>/projects/<key>.json` (0640,
// each dir it creates 0750, atomically). The owner's checkout is never read: `checkout` is stored as
// the CLI gives it (its realpath, G33). Every refusal is decided before anything is written, and is a
// CallError: `bad_request` for a bad field or an unknown account, `conflict` for an existing project
// file or clone path that does not match. Re-creating with the same checkout and account is
// idempotent: an existing fleet clone is kept as it is (checked through git(), so G98 runs on it) and
// the project file is left byte-identical. The branch itself arrives later, through `git_stream`.
// No level under `<projects>` or `<config>/projects` may resolve elsewhere, and an existing clone may
// hold no `.git` (clone-path.ts): both are 409s. Calls for one key run one at a time (fleetd is one
// process), so a second concurrent call sees what the first made.

import fs from 'node:fs';
import path from 'node:path';
import { parseFile } from '../config/schemas.ts';
import type { FleetConfig } from '../config/types.ts';
import type { Paths } from '../daemon/paths.ts';
import type { AccountName, ProjectKey } from '../domain.ts';
import { CallError } from '../socket/protocol.ts';
import { atomicWrite } from '../util/atomic-write.ts';
import { dotGitProblem, realPathProblem } from './clone-path.ts';
import { baseGitEnv, gitEnv } from './env.ts';
import { SOURCES, branchProblem, partProblem, repoProblem } from './names.ts';
import { DEPTH_CONFIG, GIT_TIMEOUT_MS, git, spawnCollect } from './run.ts';
import { ensureMergeAttributes } from './worktrees.ts';

export interface ProjectCreateReq {
  source: string;
  org: string;
  repo: string;
  account: string;
  checkout: string;
  object_format: string;
  branch: string;
  forge_remote?: string;
  /** A starter merge.json the CLI drafted from the checkout (owner, 2026-11-06): written only when the project has none. */
  merge?: unknown;
}

/** `merge`: whether the starter was written, or an existing merge.json kept; absent when the request had none. */
export interface ProjectCreateRes { key: ProjectKey; remote: string; branch_exists: boolean; merge?: 'written' | 'kept' }

export interface ProjectCreateDeps {
  paths: Paths;
  configDir: string;
  /** Read per call. */
  config: () => FleetConfig;
}

const FORGE = /^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

/** The 400s, in field order; nothing has been read or written yet. */
function checkFields(req: ProjectCreateReq, cfg: FleetConfig): void {
  const bad = (m: string): never => { throw new CallError('bad_request', m); };
  if (!(SOURCES as readonly string[]).includes(req.source)) bad(`source must be local or GitHub, not ${JSON.stringify(req.source)}`);
  const org = partProblem('the org', req.org);
  if (org !== undefined) bad(org);
  const repo = repoProblem('the repo', req.repo);
  if (repo !== undefined) bad(repo);
  const account = partProblem('the account', req.account);
  if (account !== undefined) bad(account);
  if (!cfg.accounts.has(req.account as AccountName)) bad(`no account ${JSON.stringify(req.account)} is configured`);
  if (!path.isAbsolute(req.checkout) || req.checkout.includes('\0')) bad(`the checkout must be an absolute path, not ${JSON.stringify(req.checkout)}`);
  if (req.object_format !== 'sha1' && req.object_format !== 'sha256') bad(`object_format must be sha1 or sha256, not ${JSON.stringify(req.object_format)}`);
  const branch = branchProblem(req.branch);
  if (branch !== undefined) bad(branch);
  if (req.forge_remote !== undefined && !FORGE.test(req.forge_remote)) {
    bad(`forge_remote must be an https://github.com/<org>/<repo> URL, not ${JSON.stringify(req.forge_remote)}`);
  }
  if (req.merge !== undefined) {
    const r = parseFile('merge', JSON.stringify(req.merge));
    if (!r.ok) bad(`the starter merge.json is refused: ${r.message}`);
  }
}

/** The project file's body, in a stable key order (so an unchanged project compares byte-equal). */
function projectBody(req: ProjectCreateReq): string {
  const project = {
    account: req.account,
    ...(req.forge_remote !== undefined ? { forge_remote: req.forge_remote } : {}),
    checkout: req.checkout,
  };
  return `${JSON.stringify(project, null, 2)}\n`;
}

/** The 409s for an existing project file; whether it is already what this request would write. */
function checkProjectFile(file: string, key: string, req: ProjectCreateReq, body: string): boolean {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw new CallError('conflict', `project ${key}: its project file cannot be read (${(error as NodeJS.ErrnoException).code ?? 'error'}); fix or remove it first`);
  }
  if (text === body) return true;
  let prev: unknown;
  try {
    prev = JSON.parse(text);
  } catch {
    throw new CallError('conflict', `project ${key}: its project file is not valid JSON; fix or remove it first`);
  }
  if (prev === null || typeof prev !== 'object' || Array.isArray(prev)) {
    throw new CallError('conflict', `project ${key}: its project file is not a project file; fix or remove it first`);
  }
  const p = prev as { checkout?: unknown; account?: unknown; forge_remote?: unknown };
  if (p.checkout !== req.checkout) {
    throw new CallError('conflict', p.checkout === undefined
      ? `project ${key} already exists with no checkout; edit its project file by hand`
      : `project ${key} already exists for the checkout ${String(p.checkout)}`);
  }
  if (p.account !== req.account) throw new CallError('conflict', `project ${key} already exists for the account ${String(p.account)}`);
  if (p.forge_remote !== req.forge_remote) {
    throw new CallError('conflict', `project ${key} already exists with the forge remote ${p.forge_remote === undefined ? '(none)' : String(p.forge_remote)}`);
  }
  // Same project, written differently (by hand): kept as it is.
  return true;
}

type ClonePlan = { kind: 'create' } | { kind: 'keep' };

/** The 409s for what is at the clone path; never changes it. */
async function planClone(p: Paths, clone: string, key: string, format: string): Promise<ClonePlan> {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(clone);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'create' };
    throw error;
  }
  if (!st.isDirectory()) throw new CallError('conflict', `project ${key}: ${clone} exists and is not a directory; left as it was`);
  if (fs.readdirSync(clone).length === 0) return { kind: 'create' };
  const dotGit = dotGitProblem(clone);
  if (dotGit !== undefined) throw new CallError('conflict', `project ${key}: ${dotGit}; left as it was`);
  const e = gitEnv(p, { gitDir: clone });
  let bare: string;
  let cloneFormat: string;
  try {
    // Through git(): G98's config check runs on it first.
    bare = (await git(e, ['rev-parse', '--is-bare-repository'])).stdout.trim();
    cloneFormat = (await git(e, ['rev-parse', '--show-object-format'])).stdout.trim();
  } catch (error) {
    throw new CallError('conflict', `project ${key}: ${clone} exists and is not a bare fleet clone; left as it was (${(error as Error).message})`);
  }
  if (bare !== 'true') throw new CallError('conflict', `project ${key}: ${clone} exists and is not a bare repository; left as it was`);
  if (cloneFormat !== format) {
    throw new CallError('conflict', `project ${key}: ${clone} exists with object format ${cloneFormat}, not ${format}; left as it was`);
  }
  return { kind: 'keep' };
}

/** Creates the missing levels of `dir`, each exactly `mode` whatever the umask; existing levels keep theirs. */
function mkdirs(dir: string, mode: number): void {
  const missing: string[] = [];
  for (let cur = dir; ; cur = path.dirname(cur)) {
    if (fs.existsSync(cur)) break;
    missing.push(cur);
    if (path.dirname(cur) === cur) break;
  }
  for (const d of missing.reverse()) {
    try {
      fs.mkdirSync(d, { mode });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      continue; // made meanwhile by someone else: not ours to chmod
    }
    fs.chmodSync(d, mode);
  }
}

/** After mkdirs: the levels just made (or found made meanwhile) are still where they should be. */
function recheck(key: string, root: string, parts: string[]): void {
  const moved = realPathProblem(root, parts);
  if (moved !== undefined) throw new CallError('conflict', `project ${key}: ${moved} (changed while project_add ran)`);
}

async function createClone(p: Paths, key: string, parts: string[], format: string, branch: string): Promise<void> {
  const clone = path.join(p.projects, ...parts);
  mkdirs(path.dirname(clone), 0o700);
  try {
    fs.mkdirSync(clone, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  recheck(key, p.projects, parts);
  if (!fs.lstatSync(clone).isDirectory()) throw new CallError('conflict', `project ${key}: ${clone} is not a directory`);
  fs.chmodSync(clone, 0o700);
  // Not through git(): there is no repo yet to check. fleetd's built env, no template, no --shared.
  const r = await spawnCollect([
    ...DEPTH_CONFIG.flatMap((kv) => ['-c', kv]),
    'init', '-q', '--bare', '--template=', `--object-format=${format}`, `--initial-branch=${branch}`, clone,
  ], { cwd: path.dirname(clone), env: baseGitEnv(p), timeoutMs: GIT_TIMEOUT_MS, label: 'init --bare' });
  if (r.code !== 0) throw new Error(`git init --bare ${clone} exited ${r.code ?? r.signal}: ${r.stderr.trim()}`);
  await git(gitEnv(p, { gitDir: clone }), ['config', 'receive.denyNonFastforwards', 'true']);
  ensureMergeAttributes(clone);
}

/** The calls in progress, by key: each waits for the one before it. */
const inProgress = new Map<string, Promise<unknown>>();

/** `project_add`'s work: see the header. */
export async function projectCreate(req: ProjectCreateReq, deps: ProjectCreateDeps): Promise<ProjectCreateRes> {
  checkFields(req, deps.config());
  const key = `${req.source}/${req.org}/${req.repo}`;
  const before = inProgress.get(key) ?? Promise.resolve();
  const mine = before.catch(() => undefined).then(() => createLocked(req, deps));
  const tail = mine.catch(() => undefined);
  inProgress.set(key, tail);
  void tail.then(() => { if (inProgress.get(key) === tail) inProgress.delete(key); });
  return mine;
}

async function createLocked(req: ProjectCreateReq, deps: ProjectCreateDeps): Promise<ProjectCreateRes> {
  // ---- decide everything first ----
  checkFields(req, deps.config());
  const key = `${req.source}/${req.org}/${req.repo}` as ProjectKey;
  const clone = path.join(deps.paths.projects, req.source, req.org, req.repo);
  const file = path.join(deps.configDir, 'projects', req.source, req.org, `${req.repo}.json`);
  const body = projectBody(req);
  const parts = [req.source, req.org, req.repo];
  const elsewhere = realPathProblem(deps.paths.projects, parts)
    ?? realPathProblem(path.join(deps.configDir, 'projects'), [req.source, req.org, `${req.repo}.json`]);
  if (elsewhere !== undefined) throw new CallError('conflict', `project ${key}: ${elsewhere}; left as it was`);
  const fileCurrent = checkProjectFile(file, key, req, body);
  const mergeFile = path.join(path.dirname(file), `${req.repo}.merge.json`);
  // Any existing merge.json is the owner's, whatever it holds: never replaced.
  const mergeKept = req.merge !== undefined && fs.existsSync(mergeFile);
  const plan = await planClone(deps.paths, clone, key, req.object_format);

  // ---- write ----
  if (plan.kind === 'create') await createClone(deps.paths, key, parts, req.object_format, req.branch);
  if (!fileCurrent) {
    mkdirs(path.dirname(file), 0o750);
    recheck(key, path.join(deps.configDir, 'projects'), [req.source, req.org]);
    atomicWrite(file, body, 0o640);
  }
  if (req.merge !== undefined && !mergeKept) {
    mkdirs(path.dirname(mergeFile), 0o750);
    recheck(key, path.join(deps.configDir, 'projects'), [req.source, req.org]);
    atomicWrite(mergeFile, `${JSON.stringify(req.merge, null, 2)}\n`, 0o640);
  }
  const ref = `refs/heads/${req.branch}`;
  const has = await git(gitEnv(deps.paths, { gitDir: clone }), ['show-ref', '--verify', '--quiet', ref], { okCodes: [0, 1] });
  return { key, remote: `fleet::${key}`, branch_exists: has.code === 0, ...(req.merge === undefined ? {} : { merge: mergeKept ? 'kept' : 'written' }) };
}
