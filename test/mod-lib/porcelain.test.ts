// L1 porcelain: parsing the git output 4f's push and fast-forward read (STEP-4-PLAN L1, 4f, G63, G68;
// DESIGN §2b, §4 Merge).
// Fixtures: stdout captured verbatim from git 2.53.0 runs on 2026-10-20 (worktrees, a bare repo, push
// to a bare remote with a rejecting pre-receive hook, status), except that the scratch directory
// prefix of the worktree paths was replaced with /home/a/src. Nothing below is hand-made.
// Run from the repo root:  node --import tsx --test 'test/mod-lib/*.test.ts'
//
// Seams, mod/hooks/lib/porcelain.ts (pure: strings in, values out; the caller runs git via $.process.run):
//   export function isClean(statusStdout: string): boolean
//     stdout of `git status --porcelain --untracked-files=no`; clean iff it has no non-blank line.
//   export type Worktree = { path: string; head: string; branch: string }   // branch without refs/heads/
//   export function parseWorktrees(listStdout: string): Worktree[]
//     stdout of `git worktree list --porcelain -z`: each attribute line ends in NUL and each record
//     in one more NUL, so a path may hold a newline or a space and is taken verbatim. Returns the
//     records that have a `branch` line, in order; detached and bare records are left out; other
//     attribute lines (`locked`, `locked <reason>`, `prunable <reason>`, anything new) are ignored,
//     so a locked or prunable worktree with a branch is listed. That is git's own view: it refuses
//     `git branch -f` on a branch held by a prunable worktree, and an unlocked worktree on an
//     unmounted disk reports prunable. 4f must treat a missing path as "nothing changes".
//   export function worktreeFor(listStdout: string, branch: string): string | null
//     the path where `branch` (short name) is checked out, or null when checked out nowhere.
//   export function branchOf(symbolicRefStdout: string): string | null
//     stdout of `git symbolic-ref -q HEAD` (a full ref; empty, exit 1, when HEAD is detached): strips
//     one leading `refs/heads/`; empty or anything else → null. Not `rev-parse --abbrev-ref HEAD`
//     (STEP-4-PLAN L1's wording), which prints `heads/main` when a tag named `main` exists (seen on
//     2.53.0). 4f decides "the target is checked out" with worktreeFor, never with branchOf: the
//     target may be checked out in another worktree than the cwd's.
//   export type PushOutcome = { outcome: 'pushed' | 'up-to-date' | 'behind' | 'failed'; reason: string | null }
//   export function parsePush(pushStdout: string, branch: string): PushOutcome
//     STDOUT of `git push --porcelain fleet <branch>` (the error:/hint: lines go to stderr). Lines are
//     `<flag>\t<src>:<dst>\t<summary>`; the flag is one character and may be a SPACE (a plain
//     fast-forward), so do not trim the line before reading it. Match the line whose dst is
//     refs/heads/<branch>. ' ' '*' → pushed; '=' → up-to-date; '!' with `[rejected] (fetch first)` or
//     `(non-fast-forward)` → behind (4f tries the fast-forward first); any other '!' or no line for the
//     branch → failed. `reason` is the parenthesised text, else null.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { branchOf, isClean, parsePush, parseWorktrees, worktreeFor } from '../../mod/hooks/lib/porcelain.ts';

// `git worktree list --porcelain -z` in "my repo" (which also has a tag named main): a path with a
// space, a path with a newline and a space, `locked <reason>`, a detached HEAD, `prunable <reason>`,
// and a bare `locked`.
const WORKTREES =
  'worktree /home/a/src/my repo\u0000HEAD 3a619b18a03dbf2a5362d2c38aac2213b35f4d98\u0000branch refs/heads/main\u0000\u0000'
  + 'worktree /home/a/src/odd\nname x\u0000HEAD bad603755e6140c70b0f25592a4baf577fb05254\u0000branch refs/heads/dev\u0000\u0000'
  + 'worktree /home/a/src/wt two\u0000HEAD bad603755e6140c70b0f25592a4baf577fb05254\u0000branch refs/heads/fleet/spec/3\u0000'
  + 'locked on a usb stick\u0000\u0000'
  + 'worktree /home/a/src/wt-detached\u0000HEAD bad603755e6140c70b0f25592a4baf577fb05254\u0000detached\u0000\u0000'
  + 'worktree /home/a/src/wt-gone\u0000HEAD bad603755e6140c70b0f25592a4baf577fb05254\u0000branch refs/heads/gone\u0000'
  + 'prunable gitdir file points to non-existent location\u0000\u0000'
  + 'worktree /home/a/src/wt-locked-noreason\u0000HEAD bad603755e6140c70b0f25592a4baf577fb05254\u0000branch refs/heads/lk\u0000'
  + 'locked\u0000\u0000';

// The same command in a bare repo.
const BARE = 'worktree /home/a/src/remote.git\u0000bare\u0000\u0000';

// `git push --porcelain fleet <branch>` stdout, one capture per case.
const PUSH = {
  newBranch: 'To ../remote.git\n*\trefs/heads/main:refs/heads/main\t[new branch]\nDone\n',
  fastForward: 'To ../remote.git\n \trefs/heads/main:refs/heads/main\t47b77dd..6dc830f\nDone\n',
  upToDate: 'To ../remote.git\n=\trefs/heads/main:refs/heads/main\t[up to date]\nDone\n',
  fetchFirst: 'To ../remote.git\n!\trefs/heads/main:refs/heads/main\t[rejected] (fetch first)\nDone\n',
  nonFastForward: 'To ../remote.git\n!\trefs/heads/main:refs/heads/main\t[rejected] (non-fast-forward)\nDone\n',
  hookDeclined: 'To ../remote.git\n!\trefs/heads/main:refs/heads/main\t[remote rejected] (pre-receive hook declined)\nDone\n',
  // `git push --porcelain fleet dev fleet/spec/3`
  two: 'To ../remote.git\n \trefs/heads/fleet/spec/3:refs/heads/fleet/spec/3\tc020a65..e886d8e\n'
    + '!\trefs/heads/dev:refs/heads/dev\t[rejected] (non-fast-forward)\nDone\n',
  // `git push --porcelain fleet main` when a tag named main also exists: stdout is empty, stderr
  // says "src refspec main matches more than one".
  ambiguous: '',
};

test('isClean: empty status is clean, any entry is dirty', () => {
  assert.equal(isClean(''), true);          // clean tree, or untracked files only
  assert.equal(isClean(' M a\n'), false);   // modified, unstaged
  assert.equal(isClean('M  a\n'), false);   // staged
  assert.equal(isClean('MM a\n'), false);
  assert.equal(isClean('RM a -> b\nA  c\n'), false);
});

test('parseWorktrees: the records with a branch, short names, paths verbatim', () => {
  assert.deepEqual(parseWorktrees(WORKTREES), [
    { path: '/home/a/src/my repo', head: '3a619b18a03dbf2a5362d2c38aac2213b35f4d98', branch: 'main' },
    { path: '/home/a/src/odd\nname x', head: 'bad603755e6140c70b0f25592a4baf577fb05254', branch: 'dev' },
    { path: '/home/a/src/wt two', head: 'bad603755e6140c70b0f25592a4baf577fb05254', branch: 'fleet/spec/3' },
    { path: '/home/a/src/wt-gone', head: 'bad603755e6140c70b0f25592a4baf577fb05254', branch: 'gone' },
    { path: '/home/a/src/wt-locked-noreason', head: 'bad603755e6140c70b0f25592a4baf577fb05254', branch: 'lk' },
  ]);
  assert.deepEqual(parseWorktrees(BARE), []);
  assert.deepEqual(parseWorktrees(''), []);
});

test('worktreeFor: where the target is checked out, or null', () => {
  assert.equal(worktreeFor(WORKTREES, 'main'), '/home/a/src/my repo');
  assert.equal(worktreeFor(WORKTREES, 'dev'), '/home/a/src/odd\nname x');
  assert.equal(worktreeFor(WORKTREES, 'fleet/spec/3'), '/home/a/src/wt two');
  assert.equal(worktreeFor(WORKTREES, 'gone'), '/home/a/src/wt-gone');
  assert.equal(worktreeFor(WORKTREES, 'lk'), '/home/a/src/wt-locked-noreason');
  assert.equal(worktreeFor(WORKTREES, 'spec/3'), null);
  assert.equal(worktreeFor(WORKTREES, 'refs/heads/main'), null);
  assert.equal(worktreeFor(WORKTREES, 'feature'), null);
  assert.equal(worktreeFor(BARE, 'main'), null);
});

test('branchOf: symbolic-ref output, a tag of the same name changes nothing, detached is no branch', () => {
  // `git symbolic-ref -q HEAD` in "my repo", where a tag named main also exists.
  assert.equal(branchOf('refs/heads/main\n'), 'main');
  assert.equal(branchOf('refs/heads/fleet/spec/3\n'), 'fleet/spec/3');
  assert.equal(branchOf('refs/heads/heads/main\n'), 'heads/main');   // the prefix is stripped once
  assert.equal(branchOf(''), null);                                    // detached: exit 1, no stdout
  assert.equal(branchOf('heads/main\n'), null);                        // abbrev-ref output is not accepted
  assert.equal(branchOf('HEAD\n'), null);
});

test('parsePush: pushed and up to date', () => {
  assert.deepEqual(parsePush(PUSH.fastForward, 'main'), { outcome: 'pushed', reason: null });
  assert.deepEqual(parsePush(PUSH.newBranch, 'main'), { outcome: 'pushed', reason: null });
  assert.deepEqual(parsePush(PUSH.upToDate, 'main'), { outcome: 'up-to-date', reason: null });
});

test('parsePush: the fleet ahead (fetch first, non-fast-forward) is behind', () => {
  assert.deepEqual(parsePush(PUSH.fetchFirst, 'main'), { outcome: 'behind', reason: 'fetch first' });
  assert.deepEqual(parsePush(PUSH.nonFastForward, 'main'), { outcome: 'behind', reason: 'non-fast-forward' });
});

test('parsePush: a remote refusal or a missing line is failed', () => {
  assert.deepEqual(parsePush(PUSH.hookDeclined, 'main'), { outcome: 'failed', reason: 'pre-receive hook declined' });
  assert.equal(parsePush(PUSH.ambiguous, 'main').outcome, 'failed');
  assert.equal(parsePush(PUSH.fastForward, 'dev').outcome, 'failed');
});

test('parsePush: the line for the named branch is the one read', () => {
  assert.equal(parsePush(PUSH.two, 'fleet/spec/3').outcome, 'pushed');
  assert.deepEqual(parsePush(PUSH.two, 'dev'), { outcome: 'behind', reason: 'non-fast-forward' });
  assert.equal(parsePush(PUSH.two, 'spec/3').outcome, 'failed');
});
