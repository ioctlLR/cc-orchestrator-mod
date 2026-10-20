// L1 mode-key: the $.store key for a project's orchestrator mode (STEP-4-PLAN L1, 4d, G70; DESIGN §9).
// Run from the repo root:  node --import tsx --test 'test/mod-lib/*.test.ts'
//
// Seams, mod/hooks/lib/mode-key.ts (pure: no `$`, no Node APIs, no filesystem or symlink resolution):
//   export function modeKey(gitRoot: string | null, cwd: string): string
//     `mode:<gitRoot, else cwd>`. gitRoot is the raw stdout of `git rev-parse --show-toplevel` run by
//     the caller (trailing newline tolerated); null, empty or whitespace-only (not a git repo, or
//     a bare `\n`) falls back to cwd, so the key is never `mode:` alone.
//     The path is normalized: trailing whitespace/newline and trailing slashes removed, except that
//     the filesystem root stays `/`. Spaces inside the path are kept.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { modeKey } from '../../mod/hooks/lib/mode-key.ts';

test('the git root names the project', () => {
  assert.equal(modeKey('/home/a/src/proj', '/home/a/src/proj/fleetd/src'), 'mode:/home/a/src/proj');
});

test('no git root → the cwd', () => {
  assert.equal(modeKey(null, '/home/a/notes'), 'mode:/home/a/notes');
  assert.equal(modeKey('', '/home/a/notes'), 'mode:/home/a/notes');
});

test('a whitespace-only git root is no git root: the cwd key, never `mode:`', () => {
  assert.equal(modeKey('\n', '/home/a/notes'), 'mode:/home/a/notes');
  assert.equal(modeKey('  \n', '/home/a/notes/'), 'mode:/home/a/notes');
  assert.equal(modeKey('\n', '/'), 'mode:/');
});

test('raw rev-parse stdout and trailing slashes normalize away', () => {
  assert.equal(modeKey('/home/a/src/proj\n', '/x'), 'mode:/home/a/src/proj');
  assert.equal(modeKey('/home/a/src/proj/', '/x'), 'mode:/home/a/src/proj');
  assert.equal(modeKey('/home/a/src/proj//', '/x'), 'mode:/home/a/src/proj');
  assert.equal(modeKey(null, '/home/a/notes/'), 'mode:/home/a/notes');
});

test('the filesystem root stays /', () => {
  assert.equal(modeKey(null, '/'), 'mode:/');
  assert.equal(modeKey('/\n', '/tmp'), 'mode:/');
});

test('spaces inside a path are kept', () => {
  assert.equal(modeKey('/home/a/src/my proj\n', '/x'), 'mode:/home/a/src/my proj');
});

test('one project, one key: subdirectories share it, other projects differ', () => {
  const a1 = modeKey('/home/a/src/proj\n', '/home/a/src/proj');
  const a2 = modeKey('/home/a/src/proj/', '/home/a/src/proj/mod/hooks');
  const b = modeKey('/home/a/src/proj-two', '/home/a/src/proj-two');
  assert.equal(a1, a2);
  assert.notEqual(a1, b);
});
