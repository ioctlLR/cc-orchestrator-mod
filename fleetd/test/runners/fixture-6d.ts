// Shared fixture for sub-item 6d's tests (test/runners/{land,merge,external,cleanup}.test.ts; STEP-2-PLAN
// §3 6d). Not a test file (the runner's glob is `*.test.ts`), like test/templates/harness-4d.ts.
//
// What it gives a test:
// - shims(): a dir put first on process.env.PATH for the whole file (restored after), holding
//   - `git`: records { argv, env } of every git run to <shims>/git.jsonl, then runs /usr/bin/git with the
//     same argv, stdin and exit code. fleetd's own git (run.ts's git(), env.ts's baseGitEnv) takes PATH from
//     process.env, so every git fleetd runs is seen; fleetd's are told apart by GIT_CONFIG_GLOBAL (its
//     <state>/gitconfig; the test helpers' git has /dev/null). beforeUpdateRef(script) has it run a shell
//     script once, just before fleetd's next update-ref (merge's race with the owner's push).
//   - `gh`: a fake forge CLI over a JSON state (<shims>/gh-state.json) and a local bare "forge" repo. It
//     records { argv, env } to <shims>/gh.jsonl, refuses unless GH_TOKEN is the state's token (exit 4),
//     refuses unless `--repo`/`-R` names the state's repo, and implements just enough of gh 2.46:
//     `pr view <branch|number> [--json f,..]`, `pr list --head <b> [--state s] --json f,..`,
//     `pr create --head <b> --base <t> [--title --body|--body-file]` (refused unless the head branch is on
//     the forge, i.e. pushed first), `pr edit <sel>`, `pr merge <sel>` (exactly one of --merge/--squash/
//     --rebase; `--match-head-commit` must equal the forge's head). `pr checks` is refused (exit 2): by the
//     test-review ruling external:ci reads checks as JSON (`pr view --json statusCheckRollup`), never the
//     text lines, whose check names are spoofable. `fail: { <sub>: { code, stderr } }` makes a subcommand
//     fail. JSON fields: number, state (OPEN|MERGED|CLOSED), url, headRefName, baseRefName, headRefOid,
//     mergedAt, title, body, isCrossRepository (a PR's `cross`), statusCheckRollup (gh's shapes: a CheckRun
//     { __typename, name, status, conclusion } per check, or a StatusContext { __typename, context, state }
//     for `type: 'status'`; buckets neutral and action are a CheckRun's NEUTRAL and ACTION_REQUIRED).
// - fixture(): a state dir and the harness config (test/helpers/socket-client.ts's loadHarnessConfig) with
//   the projects below, a fleetd-shaped bare clone per project (fleetClone), a bare forge per GitHub
//   project with `main` pushed, a FakeClock store, 2b's GitWorktrees, ensureGitconfig, and the accounts'
//   GitHub token files `<config>/accounts/<name>.github` (0600, the token plus a newline).
//   - BUILD_KEY local/afward/scratch   owner, checkout <root>/work/scratch, land build ("make dist")
//   - NOCO_KEY  local/afward/none      owner, no checkout, land build
//   - PR_KEY    GitHub/acme/widget     owner, forge_remote = the local bare forge, land pr, ci_checks [test]
//   - SAM_KEY   GitHub/sam/notes       second, forge_remote = its own local forge, land pr, no ci_checks
// - seedSpec(): a spec pipeline (template_def SPEC_DEF) with its land, merge-approval and merge nodes, its
//   spec worktree ensured, and optionally one commit on the spec branch.

import { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { paths, type Paths } from '../../src/daemon/paths.ts';
import { spawnSync } from 'node:child_process';
import { baseGitEnv, ensureGitconfig } from '../../src/git/env.ts';
import { GitWorktrees, type WorktreeRecord } from '../../src/git/worktrees.ts';
import type { FleetConfig } from '../../src/config/types.ts';
import type { Store } from '../../src/store/store.ts';
import type { TaskRow } from '../../src/store/tasks.ts';
import type { AccountName, Fn, Performer, ProjectKey, TaskId, TaskState } from '../../src/domain.ts';
import type { IssueSpec } from '../../src/templates/ports.ts';
import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore } from '../helpers/store.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { basicJson } from '../helpers/config-tree.ts';
import { loadHarnessConfig } from '../helpers/socket-client.ts';
import { bareRepo, fleetClone, sh } from '../helpers/git-repo.ts';

export const NODE = '/usr/bin/node';
export const SKIP: string | false = fs.existsSync(NODE) && fs.existsSync('/usr/bin/git') ? false : 'needs /usr/bin/node and /usr/bin/git';
export const BUILD_KEY = 'local/afward/scratch';
export const NOCO_KEY = 'local/afward/none';
export const PR_KEY = 'GitHub/acme/widget';
export const SAM_KEY = 'GitHub/sam/notes';
export const TOKENS = { owner: 'ghp_ownerCANARYtoken0123456789', second: 'ghp_secondCANARYtoken9876543210' } as const;
export const tokenOf = (a: AccountName): string => (TOKENS as Record<string, string>)[a]!;
export const BUILD_CMD = 'make dist';
export const DAY_MS = 24 * 60 * 60 * 1000;
export const FILES = { 'README.md': 'hello\n', 'src/a.txt': 'a\n', 'conf.txt': 'one\ntwo\nthree\n' };

/** The spec template's nodes as config.example/templates/spec.json has them (9a). */
export const SPEC_DEF = {
  name: 'spec', input: 'requirements', workspace: 'git',
  nodes: [
    { id: 'draft', function: 'produce', by: 'spec-writer', in: ['requirements'], out: ['spec'] },
    { id: 'approve', function: 'check', by: 'user', in: ['spec'], send_back: ['draft'] },
    { id: 'land', function: 'act', by: 'script:land', in: ['spec'], out: ['qa-runs[]'] },
    { id: 'merge-approval', function: 'check', by: 'user', in: ['spec'], approval: 'merge' },
    { id: 'merge', function: 'act', by: 'script:merge', in: ['spec'] },
  ],
};
export const QA_DEF = {
  name: 'qa', input: 'qa-run', workspace: 'git',
  nodes: [{ id: 'ci', function: 'check', by: 'external:ci', in: ['qa-run'] }],
};

// ---- shims on PATH ----

const FAKE_GH = `#!${NODE}
const fs = require('node:fs'), path = require('node:path'), { spawnSync } = require('node:child_process');
const dir = __dirname, stateFile = path.join(dir, 'gh-state.json');
const argv = process.argv.slice(2);
fs.appendFileSync(path.join(dir, 'gh.jsonl'), JSON.stringify({ argv, env: process.env }) + '\\n');
const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const save = () => fs.writeFileSync(stateFile, JSON.stringify(st));
const die = (code, msg) => { process.stderr.write(msg + '\\n'); process.exit(code); };
if (process.env.GH_TOKEN !== st.token) die(4, 'gh: To use GitHub CLI in automation, set the GH_TOKEN environment variable.');
const [group, cmd, ...rest] = argv;
const forgeHeadOf = (b) => {
  const r = spawnSync('/usr/bin/git', ['--git-dir', st.forge, 'rev-parse', '--verify', '-q', 'refs/heads/' + b],
    { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
  return r.status === 0 ? r.stdout.trim() : null;
};
if (group === 'api') {
  // The owner's ruling, 2026-11-05: commit statuses and Actions runs/jobs for a head sha, in REST's lowercase shapes,
  // from the same st.checks the rollup reads (statuses: type 'status'; jobs: the rest, all in one run, id 1).
  const m = new RegExp('^repos/([^/]+/[^/]+)/(commits/([0-9a-f]+)/status|actions/runs[?]head_sha=([0-9a-f]+)|actions/runs/([0-9]+)/jobs)(?:[?&]per_page=100)?$').exec(cmd ?? '');
  if (!m || m[1] !== st.repo) die(1, 'fake gh: unsupported api ' + cmd);
  if (st.fail && st.fail.api) die(st.fail.api.code, st.fail.api.stderr);
  const sha = m[3] ?? m[4];
  // The PR whose forge head is the sha; else (a test's forge holds no such branch) the last open PR.
  const pr = (sha ? st.prs.filter((p) => forgeHeadOf(p.head) === sha).at(-1) : undefined) ?? st.prs.filter((p) => p.state === 'OPEN').at(-1);
  const checks = pr ? ((st.checks ?? {})[pr.head] ?? []) : [];
  if (m[3]) {
    const statuses = checks.filter((c) => c.type === 'status').map((c) => ({ context: c.name,
      state: { pass: 'success', fail: 'failure', cancel: 'error', pending: 'pending', skipping: 'success', neutral: 'success', action: 'pending' }[c.bucket] }));
    console.log(JSON.stringify({ state: 'pending', statuses }));
  } else if (m[4]) {
    const has = checks.some((c) => c.type !== 'status');
    console.log(JSON.stringify({ total_count: has ? 1 : 0, workflow_runs: has ? [{ id: 1, name: 'ci', status: 'completed', conclusion: null }] : [] }));
  } else {
    const jobs = checks.filter((c) => c.type !== 'status').map((c) => ({ name: c.name,
      status: c.bucket === 'pending' ? 'in_progress' : 'completed',
      conclusion: { pass: 'success', fail: 'failure', cancel: 'cancelled', skipping: 'skipped', neutral: 'neutral', action: 'action_required', pending: null }[c.bucket] }));
    console.log(JSON.stringify({ total_count: jobs.length, jobs }));
  }
  process.exit(0);
}
if (group !== 'pr') die(2, 'fake gh: unsupported ' + argv.join(' '));
const VALUE = new Set(['--repo', '-R', '--json', '--head', '-H', '--base', '-B', '--title', '-t', '--body', '-b',
  '--body-file', '-F', '--state', '--match-head-commit', '--subject', '--limit', '-L', '--jq', '-q', '--template', '--author-email', '-A']);
if (cmd === 'list') VALUE.add('-s');
const flags = {}, pos = [];
for (let i = 0; i < rest.length; i++) {
  const a = rest[i];
  if (a.startsWith('--') && a.includes('=')) { flags[a.slice(0, a.indexOf('='))] = a.slice(a.indexOf('=') + 1); continue; }
  if (VALUE.has(a)) { flags[a] = rest[++i]; continue; }
  if (a.startsWith('-') && a !== '-') { flags[a] = true; continue; }
  pos.push(a);
}
const f = (...ks) => { for (const k of ks) if (flags[k] !== undefined) return flags[k]; return undefined; };
const repo = f('--repo', '-R');
if (repo !== st.repo) die(1, 'fake gh: --repo must name ' + st.repo + ', got ' + repo);
if (st.fail && st.fail[cmd]) die(st.fail[cmd].code, st.fail[cmd].stderr);
const forgeHead = (b) => {
  const r = spawnSync('/usr/bin/git', ['--git-dir', st.forge, 'rev-parse', '--verify', '-q', 'refs/heads/' + b],
    { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
  return r.status === 0 ? r.stdout.trim() : null;
};
const find = (sel) => {
  if (sel === undefined) return undefined;
  const n = /^[0-9]+$/.test(sel) ? Number(sel) : null;
  const m = st.prs.filter((p) => (n !== null ? p.number === n : p.head === sel || p.url === sel));
  return m[m.length - 1];
};
const view = (p, fields) => {
  const all = { number: p.number, state: p.state, url: p.url, headRefName: p.head, baseRefName: p.base, title: p.title,
    body: p.body, mergedAt: p.mergedAt ?? null, headRefOid: forgeHead(p.head), baseRefOid: st.baseOid ?? forgeHead(p.base), isCrossRepository: p.cross === true,
    statusCheckRollup: ((st.checks ?? {})[p.head] ?? []).map((c) => c.type === 'status'
      ? { __typename: 'StatusContext', context: c.name, state: { pass: 'SUCCESS', fail: 'FAILURE', cancel: 'ERROR', pending: 'PENDING', skipping: 'SUCCESS', neutral: 'SUCCESS', action: 'PENDING' }[c.bucket], targetUrl: 'https://ci.invalid/' + c.name }
      : { __typename: 'CheckRun', name: c.name, workflowName: 'ci', detailsUrl: 'https://ci.invalid/' + c.name,
          status: c.bucket === 'pending' ? 'IN_PROGRESS' : 'COMPLETED',
          conclusion: { pass: 'SUCCESS', fail: 'FAILURE', cancel: 'CANCELLED', skipping: 'SKIPPED', neutral: 'NEUTRAL', action: 'ACTION_REQUIRED', pending: '' }[c.bucket] }) };
  const o = {};
  for (const k of String(fields).split(',')) o[k] = Object.hasOwn(all, k) ? all[k] : null;
  return o;
};
if (f('--body-file', '-F') === '-') fs.readFileSync(0);
switch (cmd) {
  case 'view': {
    const p = find(pos[0]);
    if (!p) die(1, 'no pull requests found for branch "' + pos[0] + '"');
    const j = f('--json');
    // A private repo read with a fine-grained token (measured 2026-11-05): the rollup is refused.
    if (st.private && j && String(j).split(',').includes('statusCheckRollup')) {
      die(1, 'GraphQL: Resource not accessible by personal access token (repository.pullRequest.statusCheckRollup)');
    }
    console.log(j ? JSON.stringify(view(p, j)) : 'title:\\t' + p.title + '\\nstate:\\t' + p.state + '\\nnumber:\\t' + p.number + '\\nurl:\\t' + p.url);
    break;
  }
  case 'list': {
    const h = f('--head', '-H'), s = f('--state', '-s') ?? 'open';
    let m = st.prs.filter((p) => h === undefined || p.head === h);
    if (s !== 'all') m = m.filter((p) => p.state.toLowerCase() === s);
    const j = f('--json');
    console.log(j ? JSON.stringify(m.map((p) => view(p, j))) : m.map((p) => p.number + '\\t' + p.title + '\\t' + p.head + '\\t' + p.state).join('\\n'));
    break;
  }
  case 'create': {
    const h = f('--head', '-H'), b = f('--base', '-B');
    if (!h || !b) die(1, 'fake gh: pr create needs --head and --base');
    if (!forgeHead(h)) die(1, 'pull request create failed: ' + h + ' is not on the forge (push it first)');
    if (st.prs.some((p) => p.head === h && p.state === 'OPEN' && !p.cross)) die(1, 'a pull request for branch "' + h + '" into branch "' + b + '" already exists');
    const n = st.prs.length + 1;
    const p = { number: n, head: h, base: b, state: 'OPEN', title: f('--title', '-t') ?? '', body: f('--body', '-b') ?? '',
      url: 'https://github.com/' + st.repo + '/pull/' + n };
    st.prs.push(p); save(); console.log(p.url);
    break;
  }
  case 'edit': {
    const p = find(pos[0]);
    if (!p || p.state !== 'OPEN') die(1, 'fake gh: no open pull request ' + pos[0]);
    if (f('--title', '-t') !== undefined) p.title = f('--title', '-t');
    p.edits = (p.edits ?? 0) + 1; save(); console.log(p.url);
    break;
  }
  case 'merge': {
    const p = find(pos[0]);
    if (!p) die(1, 'no pull requests found for branch "' + pos[0] + '"');
    if (p.state !== 'OPEN') die(1, 'Pull request #' + p.number + ' is not open');
    const methods = ['--merge', '-m', '--squash', '-s', '--rebase', '-r'].filter((k) => flags[k] === true);
    if (methods.length !== 1) die(1, 'fake gh: exactly one of --merge, --squash, --rebase');
    const m = f('--match-head-commit');
    if (m !== undefined && m !== forgeHead(p.head)) die(1, 'head commit mismatch');
    // As GitHub: the base branch gets a merge commit (--merge) or one squashed commit (--squash, --rebase alike here).
    const g = (args) => spawnSync('/usr/bin/git', ['--git-dir', st.forge, ...args], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'forge', GIT_AUTHOR_EMAIL: 'forge@invalid',
      GIT_COMMITTER_NAME: 'forge', GIT_COMMITTER_EMAIL: 'forge@invalid' } });
    const base = forgeHead(p.base), head = forgeHead(p.head);
    const tree = g(['merge-tree', '--write-tree', base, head]);
    if (tree.status !== 0) die(1, 'Pull request #' + p.number + ' is not mergeable');
    const parents = flags['--merge'] || flags['-m'] ? ['-p', base, '-p', head] : ['-p', base];
    const c = g(['commit-tree', tree.stdout.trim().split('\\n')[0], ...parents, '-m', 'Merge pull request #' + p.number]);
    if (c.status !== 0 || g(['update-ref', 'refs/heads/' + p.base, c.stdout.trim(), base]).status !== 0) die(1, 'fake gh: the merge commit failed');
    p.state = 'MERGED'; p.mergedAt = '2026-10-28T12:00:00Z'; save();
    break;
  }
  case 'checks':
    die(2, 'fake gh: pr checks prints spoofable text; read pr view --json statusCheckRollup');
  default:
    die(2, 'fake gh: unsupported pr ' + cmd);
}
`;

const GIT_SHIM = `#!${NODE}
const fs = require('node:fs'), path = require('node:path'), { spawnSync } = require('node:child_process');
const argv = process.argv.slice(2);
fs.appendFileSync(path.join(__dirname, 'git.jsonl'), JSON.stringify({ argv, env: process.env }) + '\\n');
// A test's one-shot hook: run just before fleetd's first update-ref (a race with the owner's push).
const hook = path.join(__dirname, 'hook-update-ref');
if (argv.includes('update-ref') && process.env.GIT_CONFIG_GLOBAL !== '/dev/null' && fs.existsSync(hook)) {
  fs.renameSync(hook, hook + '.ran');
  spawnSync('/bin/sh', [hook + '.ran'], { stdio: 'inherit' });
}
// A test's one-shot fault: fleetd's next git with this subcommand fails (10b).
const failHook = path.join(__dirname, 'hook-fail');
if (process.env.GIT_CONFIG_GLOBAL !== '/dev/null' && fs.existsSync(failHook) && argv.includes(fs.readFileSync(failHook, 'utf8'))) {
  fs.rmSync(failHook);
  process.stderr.write('injected failure\\n');
  process.exit(128);
}
// A test's one-shot hook: fleetd's next \`git diff\` runs this script instead, with the diff's stdout (10b).
const diffHook = path.join(__dirname, 'hook-diff');
if (argv.includes('diff') && process.env.GIT_CONFIG_GLOBAL !== '/dev/null' && fs.existsSync(diffHook)) {
  fs.renameSync(diffHook, diffHook + '.ran');
  const h = spawnSync('/bin/sh', [diffHook + '.ran'], { stdio: 'inherit' });
  process.exit(h.status === null ? 137 : h.status);
}
const r = spawnSync('/usr/bin/git', argv, { stdio: 'inherit' });
process.exit(r.status === null ? 128 + (require('node:os').constants.signals[r.signal] ?? 9) : r.status);
`;

export interface Rec { argv: string[]; env: Record<string, string> }
/** `cross`: a fork's PR whose head branch has the same name (isCrossRepository; `--head` matches the name only). */
export interface PR { number: number; head: string; base: string; state: 'OPEN' | 'MERGED' | 'CLOSED'; url: string; title?: string; edits?: number; cross?: boolean }
export interface GhState {
  repo: string; forge: string; token: string; prs: PR[];
  /** A test's override of every PR's baseRefOid (the forge's base moved after fleetd fetched it). */
  baseOid?: string;
  checks?: Record<string, { name: string; bucket: 'pass' | 'fail' | 'pending' | 'skipping' | 'cancel' | 'neutral' | 'action'; type?: 'status' }[]>;
  fail?: Record<string, { code: number; stderr: string }>;
  /** A private repo read with a fine-grained token (measured 2026-11-05): `pr view --json statusCheckRollup` is refused. */
  private?: boolean;
}
export interface Shims { dir: string }

/** Call at file top level: the shim dir first on PATH for this file's process, restored after. */
export function shims(): Shims {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR ?? '/tmp'), 'fleetd-6d-shims-')));
  fs.writeFileSync(path.join(dir, 'git'), GIT_SHIM, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'gh'), FAKE_GH, { mode: 0o755 });
  let saved: string | undefined;
  before(() => { saved = process.env.PATH; process.env.PATH = `${dir}:${saved ?? '/usr/bin:/bin'}`; });
  after(() => { process.env.PATH = saved; fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir };
}

function jsonl(file: string): Rec[] {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l): Rec => JSON.parse(l) as Rec);
  } catch {
    return [];
  }
}

export const ghCalls = (s: Shims): Rec[] => jsonl(path.join(s.dir, 'gh.jsonl'));
export const gitCalls = (s: Shims): Rec[] => jsonl(path.join(s.dir, 'git.jsonl'));
export function resetCalls(s: Shims): void {
  for (const f of ['gh.jsonl', 'git.jsonl', 'hook-update-ref', 'hook-update-ref.ran', 'hook-diff', 'hook-diff.ran', 'hook-fail']) fs.rmSync(path.join(s.dir, f), { force: true });
}
/** A shell script the git shim runs once, just before fleetd's next update-ref. */
export function beforeUpdateRef(s: Shims, script: string): void {
  fs.writeFileSync(path.join(s.dir, 'hook-update-ref'), script);
}
/** A shell script the git shim runs once in place of fleetd's next `git diff`, its stdout the diff's. */
export function onNextDiff(s: Shims, script: string): void {
  fs.writeFileSync(path.join(s.dir, 'hook-diff'), script);
}
/** Fleetd's next git run with this subcommand exits 128. */
export function failNextGit(s: Shims, sub: string): void {
  fs.writeFileSync(path.join(s.dir, 'hook-fail'), sub);
}
export function setGh(s: Shims, st: GhState): void {
  fs.writeFileSync(path.join(s.dir, 'gh-state.json'), JSON.stringify(st));
}
export function ghState(s: Shims): GhState {
  return JSON.parse(fs.readFileSync(path.join(s.dir, 'gh-state.json'), 'utf8')) as GhState;
}
/** The gh subcommand pair of a call (`pr create`, ...). */
export const ghSub = (r: Rec): string => r.argv.slice(0, 2).join(' ');

/** A git argv with its `-c k=v` pairs taken out: { config, args } (args from the subcommand on). */
export function splitGit(argv: readonly string[]): { config: string[]; args: string[] } {
  const config: string[] = [];
  let i = 0;
  while (i < argv.length && (argv[i] === '-c' || argv[i]!.startsWith('--config-env'))) { config.push(argv[i + 1]!); i += 2; }
  return { config, args: argv.slice(i) };
}
/** The config a git run was given: its `-c` pairs and its GIT_CONFIG_COUNT/KEY/VALUE env, as `key=value`. */
export function givenConfig(r: Rec): string[] {
  const out = [...splitGit(r.argv).config];
  const n = Number(r.env.GIT_CONFIG_COUNT ?? 0);
  for (let i = 0; i < n; i++) out.push(`${r.env[`GIT_CONFIG_KEY_${i}`]}=${r.env[`GIT_CONFIG_VALUE_${i}`] ?? ''}`);
  return out;
}

// ---- the fixture ----

export interface Fx {
  root: string; p: Paths; cfg: FleetConfig; store: Store; clock: FakeClock; wt: GitWorktrees; s: Shims;
  clone: Record<ProjectKey, string>; src: Record<ProjectKey, string>; forge: Record<ProjectKey, string>;
  checkout: string;
  raised: IssueSpec[];
  issues: { raiseIssue(i: IssueSpec, key?: number): void };
  /** git runs made by fleetd (GIT_CONFIG_GLOBAL is its gitconfig), from the shim's log. */
  fleetGit(): Rec[];
  tokenFile(account: AccountName): string;
}

/** `keys`: the projects whose clones (and forges) are built; default all four (the config always has all four). */
export function fixture(s: Shims, o: { tokens?: AccountName[]; keys?: ProjectKey[] } = {}): Fx {
  const root = fs.realpathSync(tmpDir('fleetd-6d-'));
  const p = paths({ stateDir: path.join(root, 'state'), configDir: path.join(root, 'config'), socket: path.join(root, 'run', 'fleetd.sock') });
  ensureGitconfig(p);
  const forge: Record<ProjectKey, string> = { [PR_KEY]: path.join(root, 'forge', 'widget.git'), [SAM_KEY]: path.join(root, 'forge', 'notes.git') };
  const checkout = path.join(root, 'work', 'scratch');
  const base = basicJson('projects/local/afward/scratch.merge.json') as Record<string, unknown>;
  const build = { ...base, land: 'build', build: BUILD_CMD };
  const { ci_checks: _ci, ...noChecks } = base;
  const cfg = loadHarnessConfig(root, { overlay: {
    projects: {
      [PR_KEY]: { account: 'owner', forge_remote: forge[PR_KEY] },
      [SAM_KEY]: { account: 'second', forge_remote: forge[SAM_KEY] },
    },
    merge: {
      [BUILD_KEY]: build, [NOCO_KEY]: build,
      [PR_KEY]: { ...base, land: 'pr', ci_checks: ['test'] },
      [SAM_KEY]: { ...noChecks, land: 'pr' },
    },
  } });
  assert.deepEqual(cfg.errors, [], 'fixture: the config loads cleanly');
  assert.equal(cfg.projects.get(BUILD_KEY)?.checkout, checkout, 'fixture: the build project has a checkout');
  const clone: Record<ProjectKey, string> = {};
  const src: Record<ProjectKey, string> = {};
  const keys = o.keys ?? [BUILD_KEY, NOCO_KEY, PR_KEY, SAM_KEY];
  for (const key of keys) {
    const c = fleetClone(path.join(p.projects, ...key.split('/')), path.join(root, 'src', key.replaceAll('/', '_')), { files: FILES });
    clone[key] = c.clone;
    src[key] = c.src;
  }
  for (const key of [PR_KEY, SAM_KEY].filter((k) => keys.includes(k))) {
    bareRepo(forge[key]!);
    sh(src[key]!, ['push', '-q', forge[key]!, 'main']);
  }
  for (const a of o.tokens ?? ['owner', 'second']) {
    const f = path.join(p.configDir, 'accounts', `${a}.github`);
    fs.writeFileSync(f, `${tokenOf(a)}\n`, { mode: 0o600 });
    fs.chmodSync(f, 0o600);
  }
  const clock = new FakeClock(T0);
  const store = memoryStore(clock);
  const wt = new GitWorktrees({ paths: p, store, config: () => cfg });
  const raised: IssueSpec[] = [];
  resetCalls(s);
  return {
    root, p, cfg, store, clock, wt, s, clone, src, forge, checkout, raised,
    issues: { raiseIssue: (i: IssueSpec) => { raised.push(i); } },
    fleetGit: () => gitCalls(s).filter((r) => r.env.GIT_CONFIG_GLOBAL === p.gitconfig),
    tokenFile: (a: AccountName) => path.join(p.configDir, 'accounts', `${a}.github`),
  };
}

/** The fake forge for a GitHub project, with no PRs and the account's token. */
export function forgeFor(fx: Fx, key: ProjectKey, more: Partial<GhState> = {}): GhState {
  const account = fx.cfg.projects.get(key)!.account;
  const st: GhState = { repo: key.split('/').slice(1).join('/'), forge: fx.forge[key]!, token: tokenOf(account), prs: [], ...more };
  setGh(fx.s, st);
  return st;
}

/** A node task in `root`'s pipeline, inserted as it would stand (state given directly, no transitions). */
export function node(fx: Fx, root: TaskId, id: string, fn: Fn, performer: Performer, state: TaskState, inArt: string[] = []): TaskRow {
  const t = fx.store.tasks.insert({
    template: (fx.store.pipelines.get(root)?.template ?? 'spec'), node: id, fn, root, state, performer,
    project: fx.store.tasks.get(root)!.project, in_artifacts: inArt,
    max_attempts: 2, budget_active_ms: 45 * 60_000, created_by: 'test',
  });
  return fx.store.tasks.get(t)!;
}

export interface Spec { root: TaskId; land: TaskRow; approval: TaskRow; merge: TaskRow; rec: WorktreeRecord; head: string }

/**
 * A spec pipeline of `key` for `account` (default the project's), template_def SPEC_DEF, its spec worktree
 * ensured, and (by default) one commit on the spec branch changing conf.txt's last line.
 */
export async function seedSpec(fx: Fx, key: ProjectKey, o: { account?: AccountName; work?: Record<string, string> | null; approval?: TaskState } = {}): Promise<Spec> {
  const account = o.account ?? fx.cfg.projects.get(key)!.account;
  const root = fx.store.tx((): TaskId => {
    const at = fx.store.clock.now();
    const r = fx.store.db.prepare(
      `INSERT INTO tasks (project, template, node, function, root, seq, state, priority, max_attempts, budget_active_ms,
         in_artifacts, out_artifacts, created_by, carry_snapshot, created_at, updated_at)
       VALUES (?, 'spec', '@root', NULL, NULL, 0, 'running', 0, 2, 2700000, '[]', '[]', 'test', 0, ?, ?)`,
    ).run(key, at, at);
    const id = Number(r.lastInsertRowid);
    fx.store.db.prepare('UPDATE tasks SET root = ? WHERE id = ?').run(id, id);
    fx.store.db.prepare(
      `INSERT INTO pipelines (root, template, template_def, account, parent_task, state, rounds, round_limits,
         implicit_parent, waiting_reapproval, created_at)
       VALUES (?, 'spec', ?, ?, NULL, 'open', '{"test":0,"review":0,"qa":0}', '{"test":3,"review":3,"qa":2}', 0, 0, ?)`,
    ).run(id, JSON.stringify(SPEC_DEF), account, at);
    return id;
  });
  const land = node(fx, root, 'land', 'act', { kind: 'script', name: 'land' }, 'running');
  const approval = node(fx, root, 'merge-approval', 'check', { kind: 'user' }, o.approval ?? 'done');
  const merge = node(fx, root, 'merge', 'act', { kind: 'script', name: 'merge' }, 'running');
  const rec = await fx.wt.ensureSpec(root);
  const work = o.work === undefined ? { 'conf.txt': 'one\ntwo\nthree, as the spec has it\n' } : o.work;
  if (work !== null) workCommit(rec, work, 'spec work');
  return { root, land, approval, merge, rec, head: specHead(fx, root) };
}

/** A commit on the worktree's branch made with the test's own git (as a gate commit would leave it). */
export function workCommit(rec: WorktreeRecord, files: Record<string, string>, message = 'work'): string {
  const env = { GIT_DIR: rec.gitDir, GIT_WORK_TREE: rec.worktree };
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(rec.worktree, rel)), { recursive: true });
    fs.writeFileSync(path.join(rec.worktree, rel), body);
  }
  sh(rec.worktree, ['add', '-A'], env);
  sh(rec.worktree, ['commit', '-q', '-m', message], env);
  return sh(rec.worktree, ['rev-parse', 'HEAD'], env);
}

/** The owner moves the target: a commit in the project's source checkout pushed to the clone's main. */
export function moveTarget(fx: Fx, key: ProjectKey, files: Record<string, string>): string {
  const dir = fx.src[key]!;
  for (const [rel, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, rel), body);
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', 'owner moves main']);
  sh(dir, ['push', '-q', fx.clone[key]!, 'main']);
  return sh(dir, ['rev-parse', 'HEAD']);
}

export const refOf = (fx: Fx, key: ProjectKey, ref: string): string | null => {
  const r = sh(fx.clone[key]!, ['for-each-ref', '--format=%(objectname)', ref]);
  return r === '' ? null : r;
};
export const specHead = (fx: Fx, root: TaskId): string => {
  const key = fx.store.tasks.get(root)!.project!;
  return refOf(fx, key, `refs/heads/fleet/spec/${root}`)!;
};
/**
 * `git credential fill` for https://github.com/<repo> under fleetd's git env, given only `cred` (the
 * `credential.*` config a fleetd git run was given): what git's credential machinery answers, helpers run.
 */
export function credentialFill(fx: Fx, cred: readonly string[], repo = 'acme/widget'): string {
  const r = spawnSync('/usr/bin/git', [...cred.flatMap((kv) => ['-c', kv]), 'credential', 'fill'], {
    input: `protocol=https\nhost=github.com\npath=${repo}.git\n\n`, env: baseGitEnv(fx.p), encoding: 'utf8', timeout: 20_000,
  });
  return r.stdout ?? '';
}

/** Every string a value holds, deep (for "the token appears nowhere"). */
export function allText(v: unknown): string {
  return JSON.stringify(v) ?? '';
}
/** Every file under `dir` (recursive), contents joined: for "no file fleetd wrote holds the token". */
export function filesText(dir: string): string {
  if (!fs.existsSync(dir)) return '';
  let out = '';
  for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (e.isFile()) out += fs.readFileSync(path.join(e.parentPath, e.name), 'utf8');
  }
  return out;
}
