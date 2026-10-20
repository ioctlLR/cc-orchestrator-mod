// The policy fixture tree (STEP-1-PLAN §3 Item 5), laid at runtime into a temp dir.
//
// Why built, not committed: the tree needs a `.git` *file*, two `.gitignore`s, a
// `node_modules/` entry and symlinks pointing outside it. Committed into this repo, the
// `.git` file makes git treat the directory as a nested repository, the `.gitignore`s
// would ignore this repo's own files, the repo's root `.gitignore` drops `node_modules/`,
// and an absolute symlink cannot point at a temp dir. So `buildPolicyTree(root)` writes:
//
//   <root>/worktree/                       the task's worktree
//     .git                                 a file: "gitdir: <root>/repo.git/worktrees/w"
//     .gitignore  sub/.gitignore  sub/b.ts
//     .github/workflows/ci.yml  CLAUDE.md  node_modules/x
//     src/a.ts
//     src/alias.ts   -> a.ts               symlink inside the worktree
//     src/c.md       -> ../CLAUDE.md       symlink to executable config
//     src/gi         -> ../.gitignore      symlink to a .gitignore
//     src/leak.txt   -> <root>/outside/secret.txt
//     escape         -> <root>/outside     directory symlink pointing outside
//     dangling       -> <root>/outside/nope.txt   (target does not exist)
//     loop1 -> loop2, loop2 -> loop1       a symlink loop
//   <root>/exchange/report.txt             the session's exchange dir (read-only, §4a)
//   <root>/artifacts/notes.md              the task's artifact dir (writable, G17)
//   <root>/outside/secret.txt              outside every root
//   <root>/home/.cache/uv/  home/.cargo/bin/cargo   the sandbox $HOME with two home binds
//
// `root` is passed through realpathSync first, so every path below is canonical.

import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface PolicyTree {
  root: string;
  worktree: string;
  exchange: string;
  artifacts: string;
  outside: string;
  home: string;
}

function put(path: string, body: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
}

export function buildPolicyTree(rootDir: string): PolicyTree {
  const root = realpathSync(rootDir);
  const wt = join(root, 'worktree');
  const t: PolicyTree = {
    root,
    worktree: wt,
    exchange: join(root, 'exchange'),
    artifacts: join(root, 'artifacts'),
    outside: join(root, 'outside'),
    home: join(root, 'home'),
  };

  put(join(wt, 'src/a.ts'), 'export const a = 1;\n');
  put(join(wt, '.gitignore'), 'node_modules/\n');
  put(join(wt, 'sub/.gitignore'), '*.log\n');
  put(join(wt, 'sub/b.ts'), 'export const b = 2;\n');
  put(join(wt, '.git'), `gitdir: ${join(root, 'repo.git/worktrees/w')}\n`);
  put(join(wt, '.github/workflows/ci.yml'), 'on: push\n');
  put(join(wt, 'CLAUDE.md'), '# project\n');
  put(join(wt, 'node_modules/x'), 'module.exports = 1;\n');

  put(join(t.exchange, 'report.txt'), 'test report\n');
  put(join(t.artifacts, 'notes.md'), 'notes\n');
  put(join(t.outside, 'secret.txt'), 'secret\n');
  mkdirSync(join(t.home, '.cache/uv'), { recursive: true });
  put(join(t.home, '.cargo/bin/cargo'), '#!/bin/sh\n');

  symlinkSync('a.ts', join(wt, 'src/alias.ts'));
  symlinkSync('../CLAUDE.md', join(wt, 'src/c.md'));
  symlinkSync('../.gitignore', join(wt, 'src/gi'));
  symlinkSync(join(t.outside, 'secret.txt'), join(wt, 'src/leak.txt'));
  symlinkSync(t.outside, join(wt, 'escape'));
  symlinkSync(join(t.outside, 'nope.txt'), join(wt, 'dangling'));
  symlinkSync('loop2', join(wt, 'loop1'));
  symlinkSync('loop1', join(wt, 'loop2'));
  return t;
}
