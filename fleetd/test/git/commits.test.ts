// 2c: gate commits (STEP-2-PLAN §2.3 `Commits`, §3 2c, §6 G44; DESIGN §4 Commits and snapshots, §6
// "deny ... any .gitignore"; G43 as amended by G98; BUILD-STATUS "For 2b/2c (2a review and Fable probe)").
//
// Seam (src/git/commits.ts, new):
//   export interface Commits { commitGate(task: TaskRow, key?: number): Promise<{ commit: string }> }
//   export class GitCommits implements Commits {
//     constructor(d: { paths: Paths; store: Store; worktrees: Pick<Worktrees, 'envFor'> })
//   }
// `task` is the gate's check task (routing.ts: `commit-gate { task: <the judge's task> }`); its root's
// record (2b) names the branch, envFor(root) the git env. Violations go through src/store/snapshots.ts's
// SnapshotRepo.addViolations (test/store/snapshots.test.ts).
//
// Rules pinned here:
//   - The commit (§2c): a temporary index (GIT_INDEX_FILE, never the worker's `<gitDir>/index`) built
//     from the branch head, `git add -A`, write-tree, commit-tree with the head as its one parent,
//     `update-ref refs/heads/<branch> <new> <head>`. So the tree is the worktree as `add -A` sees it
//     from the head (.gitignore respected; a file force-added to the worker's index is not committed),
//     the branch moves to it, and HEAD stays `ref: refs/heads/<branch>`. Nothing in the worktree
//     changes. Author and committer `fleetd <fleetd@localhost>` (G43).
//   - G165 (ruled): after update-ref the worktree's own index is refreshed to the new head, files
//     untouched (a mixed reset through git() under envFor; G156 makes fleetd its only writer), so
//     `git status --porcelain` under envFor is empty after a gate; a G44 re-issue refreshes it again.
//   - Message (§4 Commits, G44): it names the gate node and the card root (and the spec root); its
//     trailers, read by `%(trailers:key=...)`, are exactly `Fleet-Task: <task id>`, `Fleet-Root:
//     <root>`, `Fleet-Gate: <node>`. Notes on the task record are model output: trailer lines in them
//     forge nothing, and do not change which commit a re-issue finds.
//   - G44: re-issued (an outbox redelivery, a fresh instance) it returns the commit carrying its
//     Fleet-Task, whether or not set-last-gate ran, even after more edits, and moves nothing; a task id
//     that is a prefix of an earlier gate's (`1` after `1x`) finds nothing and commits. Every
//     accept commits, even with nothing changed (a new gate task, a new commit on top): the trailers
//     are the record of who decided (G43).
//   - A moved branch (head ≠ the old value) is refused, not clobbered: a `git` first on PATH moves the
//     branch just before update-ref; commitGate rejects, the branch keeps the mover's commit, and the
//     worker's index is unchanged (staging is in the temp index; the refresh comes after update-ref).
//   - .gitignore (§4, §6; the observable, not the plan's mechanism, G162): the commit's `.gitignore`
//     files are the reference's, one the worker created is absent, and the reference's rules decide
//     what is in the tree: a file the edit un-ignores is absent, one it hides is present. The reference
//     is the branch head (ruled: only fleetd moves the branch, by gates and 6c's integrate commits,
//     G156), not last_gate_commit: with the branch past its last gate (a 6c-style commit) the parent is
//     the head and so is the reference.
//   - Embedded repos (2a review note; G163): untracked dirs holding `.git` (a dir or a gitfile, with or
//     without a commit) are left out, and a tracked gitlink keeps the head's entry; nothing of a nested
//     repo runs. Control: through run.ts's own git() under envFor's env, a temp-index `add -A` runs the
//     nested repo's `filter.x.clean`; and a commitless one makes plain `add -A` exit 128 (any worker
//     could otherwise block every gate).
//   - Violations (G166, ruled): recorded on the pipeline's latest attempt whose task is not the gate
//     nor any judge's (performer kind 'judge'): the worker whose tree it is; as { kind, path } entries: `gitignore` per changed .gitignore,
//     `nested-repo` per untracked dir holding `.git`, `gitlink` for a tracked gitlink path holding one.
//   - Every git through run.ts's git() (G98): each call has run.ts's `-c` set first, envFor's GIT_DIR,
//     HOME and config env, and a G98 listing under the same env before it; planted hooks stay silent, a
//     planted core.fsmonitor refuses the gate with nothing moved, a rewritten `.git` file steers nothing.
//
// Left open: the message's wording and body (the judge's accept notes are not on the task record,
// routing.ts:100-103, G166); where the temporary index lives (outside the worktree); a re-issue after a
// refusal; a project's own unpopulated submodule (G163); messages.
//
// Until src/git/commits.ts exists this file fails to import.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GitCommits } from '../../src/git/commits.ts';
import { GitWorktrees, type WorktreeRecord } from '../../src/git/worktrees.ts';
import { git, DEPTH_CONFIG, type GitEnv } from '../../src/git/run.ts';
import { ensureGitconfig } from '../../src/git/env.ts';
import { paths, type Paths } from '../../src/daemon/paths.ts';
import type { Store } from '../../src/store/store.ts';
import type { TaskRow } from '../../src/store/tasks.ts';
import type { TaskId } from '../../src/domain.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { memoryStore, seedPipeline, seedTask } from '../helpers/store.ts';
import { loadHarnessConfig } from '../helpers/socket-client.ts';
import { commit as plainCommit, fleetClone, gitTry, markerLines, markerScript, plantHook, scaf, sh } from '../helpers/git-repo.ts';

const KEY = 'local/afward/scratch';
const BASE = { 'README.md': 'hello\n', 'src/a.txt': 'a\n', '.gitignore': 'node_modules/\n*.log\n', 'sub/.gitignore': '*.tmp\n' };

interface Fx {
  root: string; p: Paths; store: Store; wt: GitWorktrees; commits: GitCommits; clone: string; src: string;
  head: string; marker: string; spec: TaskId; card: TaskId; rec: WorktreeRecord; tests: TaskId; attempt: number;
}

async function fixture(o: { before?: (src: string, clone: string) => void } = {}): Promise<Fx> {
  const root = tmpDir('fleetd-gate-');
  const p = paths({ stateDir: path.join(root, 'state'), configDir: path.join(root, 'config'), socket: path.join(root, 'run', 'fleetd.sock') });
  ensureGitconfig(p);
  const cfg = loadHarnessConfig(root);
  assert.deepEqual(cfg.errors, [], 'harness: the config loads');
  const c = fleetClone(path.join(p.projects, ...KEY.split('/')), path.join(root, 'src'), { files: BASE });
  o.before?.(c.src, c.clone);
  const store = memoryStore();
  const wt = new GitWorktrees({ paths: p, store, config: () => cfg });
  const spec = seedPipeline(store, { template: 'spec', project: KEY });
  const spawn = seedTask(store, spec, { node: 'cards', fn: 'spawn', state: 'running' });
  const card = seedPipeline(store, { template: 'software', project: KEY, parent_task: spawn });
  const rec = await wt.ensureCard(card);
  const tests = seedTask(store, card, { node: 'tests', fn: 'produce', state: 'done' });
  store.tasks.update(tests, { performer: { kind: 'agent', type: 'test-writer' } });
  const attempt = startAttempt(store, tests);
  store.attempts.end(attempt, { state: 'done' });
  const commits = new GitCommits({ paths: p, store, worktrees: wt });
  return { root, p, store, wt, commits, ...c, head: sh(c.clone, ['rev-parse', 'refs/heads/main']), marker: path.join(root, 'MARKER'), spec, card, rec, tests, attempt };
}

const startAttempt = (store: Store, task: TaskId) =>
  store.attempts.start({ task, endpoint: 'local', model: 'm', account: 'owner', agent_type_def: {}, template_def: {} });

/** A done gate task in the card's pipeline (with an ended judge attempt of its own), re-read as the engine does. */
function gate(fx: Fx, node = 'judge-tests', notes?: unknown): TaskRow {
  const id = seedTask(fx.store, fx.card, { node, fn: 'check', state: 'done' });
  fx.store.tasks.update(id, { performer: { kind: 'judge' }, ...(notes !== undefined ? { notes } : {}) });
  fx.store.attempts.end(startAttempt(fx.store, id), { state: 'done' });
  return fx.store.tasks.get(id)!;
}

function write(dir: string, files: Record<string, string | null>): void {
  for (const [rel, body] of Object.entries(files)) {
    const f = path.join(dir, rel);
    if (body === null) { fs.rmSync(f, { recursive: true, force: true }); continue; }
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, body);
  }
}

const branchAt = (fx: Fx) => sh(fx.clone, ['rev-parse', `refs/heads/${fx.rec.branch}`]);
const names = (fx: Fx, rev: string) => sh(fx.clone, ['ls-tree', '-r', '--name-only', rev]).split('\n').filter(Boolean);
const entry = (fx: Fx, rev: string, p: string) => sh(fx.clone, ['ls-tree', rev, '--', p]);
const blob = (fx: Fx, rev: string, p: string) => { const r = gitTry(fx.clone, ['rev-parse', '-q', '--verify', `${rev}:${p}`]); return r.status === 0 ? r.stdout.trim() : undefined; };
const trailers = (fx: Fx, c: string, key: string) =>
  sh(fx.clone, ['log', '-1', `--format=%(trailers:key=${key},valueonly)`, c]).split('\n').map((s) => s.trim()).filter(Boolean);
const violations = (fx: Fx, attempt: number) =>
  ((fx.store.attempts.get(attempt)?.policy_violations ?? []) as { kind: string; path: string }[]).map((v) => `${v.kind}:${v.path}`).sort();

/** The worktree as plain `add -A` sees it from `base` (an independent temp index; .gitignore as on disk). */
function contentTree(fx: Fx, base: string): string {
  const env = { GIT_DIR: fx.rec.gitDir, GIT_WORK_TREE: fx.rec.worktree, GIT_INDEX_FILE: path.join(fx.root, `idx-${crypto.randomUUID()}`) };
  sh(fx.rec.worktree, ['read-tree', base], env);
  sh(fx.rec.worktree, ['add', '-A'], env);
  return sh(fx.rec.worktree, ['write-tree'], env);
}

/** What the gate must leave alone: HEAD and every byte under the worktree (the index is G165's refresh). */
function untouched(fx: Fx): { head: string; files: string[] } {
  const hash = (f: string) => crypto.createHash('sha1').update(fs.readFileSync(f)).digest('hex');
  const files = fs.readdirSync(fx.rec.worktree, { recursive: true }).map(String).sort()
    .map((rel) => { const f = path.join(fx.rec.worktree, rel); return fs.lstatSync(f).isFile() ? `${rel} ${hash(f)}` : `${rel}/`; });
  return { head: fs.readFileSync(path.join(fx.rec.gitDir, 'HEAD'), 'utf8'), files };
}

/** `git status --porcelain` under envFor (no untracked files with `tracked`). */
const status = async (fx: Fx, tracked = false) =>
  (await git(fx.wt.envFor(fx.card), ['status', '--porcelain', ...(tracked ? ['--untracked-files=no'] : [])])).stdout;

// ---- a `git` first on PATH (baseGitEnv takes PATH from process.env at each call) --------------------

interface Call { args: string[]; env: Record<string, string | undefined> }
const ENV_KEYS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'HOME'];

function gitShim(root: string) {
  const dir = path.join(root, 'shim');
  fs.mkdirSync(dir);
  const b64 = (v: string) => `$(printf '%s' "${v}" | base64 -w0)`;
  fs.writeFileSync(path.join(dir, 'git'), [
    '#!/bin/sh', `d='${dir}'`,
    'if [ -e "$d/armed" ]; then',
    `  l=''; for a in "$@"; do l="$l${b64('$a')} "; done; l="$l$(printf '\\t')"`,
    `  for v in ${ENV_KEYS.join(' ')}; do eval "x=\\\${$v-__unset__}"; l="$l${b64('$v=$x')} "; done`,
    '  printf \'%s\\n\' "$l" >> "$d/log"',
    'fi',
    'if [ -e "$d/race" ]; then case " $* " in *" update-ref "*) r=$(cat "$d/race"); rm -f "$d/race"; /usr/bin/git update-ref $r ;; esac; fi',
    'exec /usr/bin/git "$@"', '',
  ].join('\n'), { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${dir}:${oldPath ?? '/usr/bin:/bin'}`;
  const dec = (s: string) => Buffer.from(s, 'base64').toString('utf8');
  return {
    arm: () => fs.writeFileSync(path.join(dir, 'armed'), ''),
    race: (ref: string, oid: string) => fs.writeFileSync(path.join(dir, 'race'), `${ref} ${oid}`),
    raced: () => !fs.existsSync(path.join(dir, 'race')),
    disarm: (): Call[] => {
      fs.rmSync(path.join(dir, 'armed'));
      return fs.readFileSync(path.join(dir, 'log'), 'utf8').split('\n').filter(Boolean).map((l) => {
        const [a = '', e = ''] = l.split('\t');
        const env = Object.fromEntries(e.split(' ').slice(0, -1).map(dec).map((kv) => {
          const i = kv.indexOf('=');
          return [kv.slice(0, i), kv.slice(i + 1) === '__unset__' ? undefined : kv.slice(i + 1)];
        }));
        return { args: a.split(' ').slice(0, -1).map(dec), env };
      });
    },
    restore: () => { if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath; },
  };
}

const DEPTH = DEPTH_CONFIG.flatMap((kv) => ['-c', kv]);
const LISTING = 'config --show-origin --list -z';

/** Every call went through run.ts's git() under `e`: the -c set first, G98's listing before each command. */
function assertThroughGit(calls: Call[], e: GitEnv, need: string[]): void {
  const pending = new Map<string, number>();
  for (const c of calls) {
    assert.deepEqual(c.args.slice(0, DEPTH.length), DEPTH, `run.ts's -c set leads: ${c.args.join(' ')}`);
    assert.equal(c.env.GIT_DIR, e.gitDir, "envFor's GIT_DIR, never the worktree's .git file");
    for (const k of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'HOME']) assert.equal(c.env[k], e.env[k], k);
    const rest = c.args.slice(DEPTH.length).join(' ');
    const k = JSON.stringify(c.env);
    if (rest === LISTING) { pending.set(k, (pending.get(k) ?? 0) + 1); continue; }
    assert.ok((pending.get(k) ?? 0) > 0, `G98's listing ran under the same env before: ${rest}`);
    pending.set(k, pending.get(k)! - 1);
  }
  const cmds = calls.map((c) => sub(c.args.slice(DEPTH.length)));
  for (const n of need) assert.ok(cmds.some((a) => a[0] === n && (n !== 'add' || a.includes('-A'))), `${n} ran through git()`);
}

/** The subcommand and its args, past any leading options (`-c k=v`, `-C dir`, `--literal-pathspecs`). */
function sub(args: string[]): string[] {
  let i = 0;
  while (i < args.length && args[i]!.startsWith('-')) i += args[i] === '-c' || args[i] === '-C' ? 2 : 1;
  return args.slice(i);
}

// ---- embedded repos -----------------------------------------------------------------------------------

/** main gains a gitlink vendor/lib: a nested repo whose committed .gitattributes names filter x. */
function addGitlink(src: string, clone: string): void {
  scaf(path.join(src, 'vendor', 'lib'), { files: { '.gitattributes': '* filter=x\n', 'n.txt': 'n\n' } });
  sh(src, ['add', 'vendor/lib']);
  sh(src, ['commit', '-qm', 'gitlink']);
  sh(src, ['push', '-q', clone, 'main']);
}

/** What a worker can do in its worktree: populate vendor/lib at the gitlink's commit, give it a clean filter, dirty it. */
function populateGitlink(fx: Fx): void {
  const dst = path.join(fx.rec.worktree, 'vendor', 'lib');
  fs.rmSync(dst, { recursive: true, force: true });
  fs.cpSync(path.join(fx.src, 'vendor', 'lib'), dst, { recursive: true });
  sh(dst, ['config', 'filter.x.clean', markerScript(path.join(fx.root, 'clean.sh'), fx.marker, 'clean')]);
  fs.writeFileSync(path.join(dst, 'n.txt'), 'changed\n');
}

describe('commitGate: a temp index from the head, add -A, write-tree, commit-tree, update-ref (§4 Commits)', { timeout: 60_000 }, () => {
  it('commits the worktree onto the branch head with fleetd as author and the trailers; the worktree, index and HEAD stay as they were', async () => {
    const fx = await fixture();
    write(fx.rec.worktree, { 'test/a.test.js': 't\n', 'src/a.txt': 'a2\n', 'debug.log': 'x\n', 'node_modules/p/i.js': 'dep\n', 'README.md': null });
    sh(fx.rec.worktree, ['add', '-f', 'debug.log']); // the worker's own index holds an ignored file
    const expected = contentTree(fx, fx.head);
    const before = untouched(fx);
    const g = gate(fx);
    const { commit } = await fx.commits.commitGate(g);
    assert.equal(branchAt(fx), commit);
    assert.equal(sh(fx.clone, ['rev-parse', `${commit}^{tree}`]), expected);
    assert.equal(sh(fx.clone, ['rev-list', '--parents', '-n1', commit]), `${commit} ${fx.head}`, 'one parent: the head');
    assert.deepEqual(names(fx, commit), ['.gitignore', 'src/a.txt', 'sub/.gitignore', 'test/a.test.js']);
    assert.equal(sh(fx.clone, ['log', '-1', '--format=%an <%ae>|%cn <%ce>', commit]), 'fleetd <fleetd@localhost>|fleetd <fleetd@localhost>');
    assert.deepEqual(trailers(fx, commit, 'Fleet-Task'), [String(g.id)]);
    assert.deepEqual(trailers(fx, commit, 'Fleet-Root'), [String(fx.card)]);
    assert.deepEqual(trailers(fx, commit, 'Fleet-Gate'), ['judge-tests']);
    const msg = sh(fx.clone, ['log', '-1', '--format=%B', commit]);
    for (const w of ['judge-tests', String(fx.card), String(fx.spec)]) assert.match(msg, new RegExp(`\\b${w}\\b`), `the message names ${w}`);
    assert.deepEqual(untouched(fx), before);
    assert.equal(before.head, `ref: refs/heads/${fx.rec.branch}\n`);
    assert.equal(await status(fx), '', "G165: the worker's index is refreshed to the new head");
  });

  it('re-issued it returns the same commit: after more edits, from a fresh instance, after set-last-gate (G44); a new gate commits again', async () => {
    const fx = await fixture();
    write(fx.rec.worktree, { 'test/a.test.js': 't\n' });
    const g = gate(fx);
    const { commit } = await fx.commits.commitGate(g);
    write(fx.rec.worktree, { 'later.txt': 'l\n' });
    sh(fx.rec.worktree, ['read-tree', fx.head]); // a crash between update-ref and the refresh
    assert.notEqual(await status(fx, true), '', 'harness: the index is stale');
    assert.equal((await fx.commits.commitGate(g)).commit, commit);
    assert.equal(await status(fx, true), '', 'the re-issue refreshes the index again');
    assert.equal((await new GitCommits({ paths: fx.p, store: fx.store, worktrees: fx.wt }).commitGate(g)).commit, commit);
    fx.store.pipelines.setLastGate(fx.card, commit);
    assert.equal((await fx.commits.commitGate(g)).commit, commit, 'found when last_gate_commit is that commit');
    assert.equal(branchAt(fx), commit, 'nothing moved');
    write(fx.rec.worktree, { 'later.txt': null });
    const g2 = gate(fx, 'judge-card');
    const next = (await fx.commits.commitGate(g2)).commit;
    assert.notEqual(next, commit, 'an accept with nothing changed still commits');
    assert.equal(sh(fx.clone, ['rev-list', '--parents', '-n1', next]), `${next} ${commit}`);
    assert.equal(sh(fx.clone, ['rev-parse', `${next}^{tree}`]), sh(fx.clone, ['rev-parse', `${commit}^{tree}`]));
    assert.deepEqual([trailers(fx, next, 'Fleet-Task'), trailers(fx, next, 'Fleet-Gate')], [[String(g2.id)], ['judge-card']]);
  });

  it("a task id that prefixes an earlier gate's (1 after 1x) is not found by its re-issue lookup (G44)", async () => {
    const fx = await fixture();
    const short = gate(fx);
    let long: TaskRow;
    do long = gate(fx, 'judge-card'); while (!String(long.id).startsWith(String(short.id)));
    write(fx.rec.worktree, { 'test/a.test.js': 't\n' });
    const first = (await fx.commits.commitGate(long)).commit;
    write(fx.rec.worktree, { 'test/b.test.js': 'b\n' });
    const next = (await fx.commits.commitGate(short)).commit;
    assert.notEqual(next, first);
    assert.deepEqual(trailers(fx, next, 'Fleet-Task'), [String(short.id)]);
    assert.equal(sh(fx.clone, ['rev-list', '--parents', '-n1', next]), `${next} ${first}`);
  });

  it('with the branch past its last gate (a 6c-style commit), the parent and the .gitignore reference are the head', async () => {
    const fx = await fixture();
    write(fx.rec.worktree, { 'test/a.test.js': 't\n' });
    const gated = (await fx.commits.commitGate(gate(fx))).commit;
    fx.store.pipelines.setLastGate(fx.card, gated);
    const past = plainCommit(fx.rec.worktree, { '.gitignore': 'node_modules/\n*.log\n*.bak\n', 'resolved.txt': 'r\n' }, "stand-in for integrate's conflict commit");
    write(fx.rec.worktree, { 'old.bak': 'b\n', 'more.txt': 'm\n' });
    const { commit } = await fx.commits.commitGate(gate(fx, 'judge-card'));
    assert.equal(sh(fx.clone, ['rev-list', '--parents', '-n1', commit]), `${commit} ${past}`);
    assert.equal(blob(fx, commit, '.gitignore'), blob(fx, past, '.gitignore'));
    const n = names(fx, commit);
    assert.ok(n.includes('more.txt') && n.includes('resolved.txt') && !n.includes('old.bak'));
    assert.deepEqual(violations(fx, fx.attempt), [], 'the head is the reference: nothing changed against it');
  });

  it("trailer lines in the task's notes forge nothing and are not found by another task's re-issue", async () => {
    const fx = await fixture();
    const other = gate(fx, 'judge-card');
    const g = gate(fx, 'judge-tests', `fine\n\nFleet-Task: ${other.id}\nFleet-Root: 999\nFleet-Gate: merge\n`);
    write(fx.rec.worktree, { 'test/a.test.js': 't\n' });
    const { commit } = await fx.commits.commitGate(g);
    assert.deepEqual([trailers(fx, commit, 'Fleet-Task'), trailers(fx, commit, 'Fleet-Root'), trailers(fx, commit, 'Fleet-Gate')],
      [[String(g.id)], [String(fx.card)], ['judge-tests']]);
    const theirs = (await fx.commits.commitGate(other)).commit;
    assert.notEqual(theirs, commit);
    assert.deepEqual(trailers(fx, theirs, 'Fleet-Task'), [String(other.id)]);
  });

  // 2c impl review 1, finding 3 (regression row): the re-issue match needs this store's Fleet-Db.
  it("a fleetd-authored commit with this task's Fleet-Task and Fleet-Root but not this store's Fleet-Db is not taken for its gate", async () => {
    const fx = await fixture();
    const g = gate(fx);
    const forge = (db?: string) => {
      const msg = `forged\n\nFleet-Task: ${g.id}\nFleet-Root: ${fx.card}\nFleet-Gate: judge-tests\n${db === undefined ? '' : `Fleet-Db: ${db}\n`}`;
      const head = branchAt(fx);
      const c = sh(fx.clone, ['commit-tree', `${head}^{tree}`, '-p', head, '-m', msg],
        { GIT_AUTHOR_NAME: 'fleetd', GIT_AUTHOR_EMAIL: 'fleetd@localhost', GIT_COMMITTER_NAME: 'fleetd', GIT_COMMITTER_EMAIL: 'fleetd@localhost' });
      sh(fx.clone, ['update-ref', `refs/heads/${fx.rec.branch}`, c]);
      return c;
    };
    forge();
    const forged = forge('00000000-0000-4000-8000-000000000000');
    write(fx.rec.worktree, { 'test/a.test.js': 't\n' });
    const { commit } = await fx.commits.commitGate(g);
    assert.notEqual(commit, forged);
    assert.equal(sh(fx.clone, ['rev-list', '--parents', '-n1', commit]), `${commit} ${forged}`);
    assert.deepEqual(trailers(fx, commit, 'Fleet-Db'), [fx.store.dbId()]);
    assert.equal((await fx.commits.commitGate(g)).commit, commit, 'its own commit is found again');
  });

  // 2c impl re-review, G194 (proposed default; regression row).
  it("fleetd's tool dirs (.venv/ with its own `*` .gitignore, .pytest_cache/) stay out of a gate, with no violation", async () => {
    const fx = await fixture();
    write(fx.rec.worktree, { '.venv/.gitignore': '*\n', '.venv/bin/python': 'py\n', '.pytest_cache/v/x': 'c\n', 'test/a.test.js': 't\n' });
    const { commit } = await fx.commits.commitGate(gate(fx));
    assert.deepEqual(names(fx, commit), ['.gitignore', 'README.md', 'src/a.txt', 'sub/.gitignore', 'test/a.test.js']);
    assert.deepEqual(violations(fx, fx.attempt), []);
  });

  // 2c impl review 1, finding 2 (regression row).
  it('an untracked name that is not UTF-8 does not block the gate: left out, recorded as path-encoding', async () => {
    const fx = await fixture();
    const bad = Buffer.concat([Buffer.from(`${fx.rec.worktree}/`), Buffer.from([0x62, 0x61, 0x64, 0xff])]);
    fs.writeFileSync(bad, 'b\n');
    try {
      write(fx.rec.worktree, { 'test/a.test.js': 't\n' });
      const { commit } = await fx.commits.commitGate(gate(fx));
      assert.deepEqual(names(fx, commit), ['.gitignore', 'README.md', 'src/a.txt', 'sub/.gitignore', 'test/a.test.js']);
      assert.deepEqual(violations(fx, fx.attempt), ['path-encoding:"bad\\377"']);
    } finally {
      fs.rmSync(bad, { force: true }); // tmpDir's cleanup walks names as UTF-8 strings
    }
  });

  it('a branch moved under it (old ≠ head at update-ref) is refused, not clobbered', async () => {
    const fx = await fixture();
    const shim = gitShim(fx.root);
    try {
      const moved = sh(fx.clone, ['commit-tree', `${fx.head}^{tree}`, '-p', fx.head, '-m', 'moved by someone else']);
      write(fx.rec.worktree, { 'test/a.test.js': 't\n' });
      shim.race(`refs/heads/${fx.rec.branch}`, moved);
      const index = fs.readFileSync(path.join(fx.rec.gitDir, 'index'));
      await assert.rejects(fx.commits.commitGate(gate(fx)));
      assert.deepEqual(fs.readFileSync(path.join(fx.rec.gitDir, 'index')), index, "a refused gate leaves the worker's index alone: it never stages there");
      assert.ok(shim.raced(), 'harness: the branch moved just before an update-ref');
      assert.equal(branchAt(fx), moved);
      assert.equal(sh(fx.clone, ['rev-list', `${fx.head}..refs/heads/${fx.rec.branch}`]), moved, 'the mover’s commit only');
    } finally {
      shim.restore();
    }
  });
});

describe('what the gate commits: .gitignore and embedded repos (§4, §6; G162, G163)', { timeout: 60_000 }, () => {
  it('the reference’s .gitignore files and rules decide the tree; each change is a violation on the worker’s attempt', async () => {
    const fx = await fixture();
    write(fx.rec.worktree, {
      '.gitignore': 'node_modules/\nhidden.txt\n', 'app.log': 'un-ignored by the edit\n', 'hidden.txt': 'hidden by the edit\n',
      'sub/.gitignore': null, 'sub/x.tmp': 'ignored by the reference\n', 'new/.gitignore': 'secret\n', 'new/secret': 's\n',
    });
    const judged = fx.store.attempts.byTask(gate(fx, 'judge-other').id)[0]!.id; // another judge's attempt, after the worker's
    const { commit } = await fx.commits.commitGate(gate(fx));
    for (const p of ['.gitignore', 'sub/.gitignore']) assert.equal(blob(fx, commit, p), blob(fx, fx.head, p), `${p} is the reference's`);
    const n = names(fx, commit);
    assert.ok(n.includes('hidden.txt') && n.includes('new/secret'), 'what the edits hide is committed');
    assert.ok(!n.includes('app.log') && !n.includes('sub/x.tmp') && !n.includes('new/.gitignore'), 'what the reference ignores is not');
    assert.deepEqual(violations(fx, fx.attempt), ['gitignore:.gitignore', 'gitignore:new/.gitignore', 'gitignore:sub/.gitignore']);
    assert.equal(fx.store.attempts.get(judged)?.policy_violations, null, "never on a judge's attempt");
  });

  it('untracked dirs holding .git are left out, a tracked gitlink keeps the head’s entry, and no nested filter runs', async () => {
    const fx = await fixture({ before: addGitlink });
    populateGitlink(fx);
    const e = fx.wt.envFor(fx.card);
    const tmp = { ...e, env: { ...e.env, GIT_INDEX_FILE: path.join(fx.root, 'control-index') } };
    await git(tmp, ['read-tree', fx.rec.branch]);
    await git(tmp, ['add', '-A']);
    assert.ok(markerLines(fx.marker).includes('clean'), "control: fleetd's own git() runs the nested repo's filter under add -A");
    fs.rmSync(fx.marker);
    scaf(path.join(fx.rec.worktree, 'plain'));
    sh(fx.rec.worktree, ['init', '-q', 'empty']);
    sh(fx.rec.worktree, ['init', '-q', 'deep/er/nest']);
    write(fx.rec.worktree, { 'gf/.git': `gitdir: ${path.join(fx.src, 'vendor', 'lib', '.git')}\n`, 'gf/z.txt': 'z\n', 'src/b.txt': 'b\n' });
    assert.notEqual(gitTry(fx.rec.worktree, ['add', '-A'], { GIT_INDEX_FILE: path.join(fx.root, 'ctl2') }).status, 0, 'control: a commitless nested repo fails plain add -A');
    fs.rmSync(fx.marker, { force: true });
    const judged = fx.store.attempts.byTask(gate(fx, 'judge-other').id)[0]!.id; // another judge's attempt, after the worker's
    const { commit } = await fx.commits.commitGate(gate(fx));
    assert.deepEqual(markerLines(fx.marker), [], 'no nested filter ran');
    assert.equal(entry(fx, commit, 'vendor/lib'), entry(fx, fx.head, 'vendor/lib'));
    assert.match(entry(fx, commit, 'vendor/lib'), /^160000 commit /);
    const n = names(fx, commit);
    assert.ok(n.includes('src/b.txt'));
    for (const p of ['plain', 'empty', 'deep', 'gf']) assert.ok(!n.some((x) => x === p || x.startsWith(`${p}/`)), `${p} left out`);
    assert.deepEqual(violations(fx, fx.attempt),
      ['gitlink:vendor/lib', 'nested-repo:deep/er/nest', 'nested-repo:empty', 'nested-repo:gf', 'nested-repo:plain']);
    assert.equal(fx.store.attempts.get(judged)?.policy_violations, null, "never on a judge's attempt");
  });
});

describe('every git through run.ts git() with envFor’s env; nothing planted runs (G43, G98)', { timeout: 60_000 }, () => {
  it("each call carries run.ts's -c set, envFor's GIT_DIR and config env, after G98's listing", async () => {
    const fx = await fixture();
    const shim = gitShim(fx.root);
    try {
      write(fx.rec.worktree, { 'test/a.test.js': 't\n' });
      const g = gate(fx);
      shim.arm();
      await fx.commits.commitGate(g);
      assertThroughGit(shim.disarm(), fx.wt.envFor(fx.card), ['add', 'write-tree', 'commit-tree', 'update-ref']);
    } finally {
      shim.restore();
    }
  });

  it('planted hooks stay silent, a rewritten .git file steers nothing, a planted fsmonitor refuses the gate unrun', async () => {
    const fx = await fixture();
    for (const h of ['pre-commit', 'post-commit', 'post-index-change', 'reference-transaction']) plantHook(path.join(fx.clone, 'hooks'), h, fx.marker);
    const decoy = scaf(path.join(fx.root, 'decoy'), { files: { 'decoy.txt': 'd\n' } });
    plantHook(path.join(decoy.gitDir, 'hooks'), 'reference-transaction', fx.marker);
    const decoyRefs = sh(decoy.dir, ['for-each-ref']);
    fs.writeFileSync(path.join(fx.rec.worktree, '.git'), `gitdir: ${decoy.gitDir}\n`);
    write(fx.rec.worktree, { 'test/a.test.js': 't\n' });
    const { commit } = await fx.commits.commitGate(gate(fx));
    assert.equal(branchAt(fx), commit);
    assert.ok(names(fx, commit).includes('test/a.test.js') && !names(fx, commit).includes('decoy.txt'));
    assert.equal(sh(decoy.dir, ['for-each-ref']), decoyRefs);
    assert.deepEqual(markerLines(fx.marker), []);
    gitTry(fx.clone, ['update-ref', 'refs/ctl', fx.head]);
    assert.ok(markerLines(fx.marker).includes('reference-transaction'), "control: the clone's hooks fire under plain git");
    fs.rmSync(fx.marker);

    sh(fx.clone, ['config', 'core.fsmonitor', markerScript(path.join(fx.root, 'fsm.sh'), fx.marker, 'fsmonitor')]);
    write(fx.rec.worktree, { 'more.txt': 'm\n' });
    await assert.rejects(fx.commits.commitGate(gate(fx, 'judge-card')), /core\.fsmonitor/);
    assert.equal(branchAt(fx), commit, 'nothing moved');
    assert.deepEqual(markerLines(fx.marker), []);
    sh(fx.clone, ['worktree', 'add', '-q', '-b', 'ctl', path.join(fx.root, 'ctl'), 'main']);
    gitTry(path.join(fx.root, 'ctl'), ['status', '--porcelain']);
    assert.ok(markerLines(fx.marker).includes('fsmonitor'), 'control: the fsmonitor runs under plain git');
  });

  it('a gate task whose root has no worktree record is refused with nothing written', async () => {
    const fx = await fixture();
    const loose = seedPipeline(fx.store, { template: 'software', project: KEY });
    const t = seedTask(fx.store, loose, { node: 'judge-tests', fn: 'check', state: 'done' });
    const before = sh(fx.clone, ['for-each-ref']);
    await assert.rejects(fx.commits.commitGate(fx.store.tasks.get(t)!));
    assert.equal(sh(fx.clone, ['for-each-ref']), before);
  });
});
