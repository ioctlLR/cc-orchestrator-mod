// clone-path: checks on the path of a clone under `<projects>` before fleetd's git acts on it (2a
// rework; impl review 1). Shared by project-create.ts and stream.ts.
//
// - realPathProblem: no level under the root may resolve elsewhere (a symlink at `<projects>/<source>`
//   or `<source>/<org>` would send fleetd to another project's clone). The root itself may be a
//   symlink (a host's layout); only what is below it is compared.
// - dotGitProblem: `<clone>/.git` must not exist in any form. receive-pack has no `--strict`: its
//   enter_repo tries `<dir>/.git` (a dir or a gitfile) before `<dir>`, so a planted `.git` would send a
//   push to a repo that G98's check (GIT_DIR=<clone>) never listed.

import fs from 'node:fs';
import path from 'node:path';

/** Why an existing level of `<root>/<parts...>` is not the real directory it names, or undefined. */
export function realPathProblem(root: string, parts: readonly string[]): string | undefined {
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    return `${root} cannot be resolved (${(error as NodeJS.ErrnoException).code ?? 'error'})`;
  }
  for (let i = 1; i <= parts.length; i++) {
    const p = path.join(root, ...parts.slice(0, i));
    const want = path.join(realRoot, ...parts.slice(0, i));
    let real: string;
    try {
      real = fs.realpathSync(p);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      return `${p} cannot be resolved (${(error as NodeJS.ErrnoException).code ?? 'error'})`;
    }
    if (real !== want) return `${p} resolves to ${real}, not ${want}`;
  }
  return undefined;
}

/** Why `<clone>/.git` is a problem (it exists, as anything), or undefined when it is absent. */
export function dotGitProblem(clone: string): string | undefined {
  const p = path.join(clone, '.git');
  try {
    const st = fs.lstatSync(p);
    const kind = st.isDirectory() ? 'directory' : st.isSymbolicLink() ? 'symlink' : st.isFile() ? 'file' : 'special file';
    return `${p} exists (a ${kind}): git would take it for the repository, and a fleet clone is a bare repository with none`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    return `${p} cannot be checked (${(error as NodeJS.ErrnoException).code ?? 'error'})`;
  }
}
