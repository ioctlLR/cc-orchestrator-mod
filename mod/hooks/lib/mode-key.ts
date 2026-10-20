// L1 mode-key: the $.store key under which /fleet on|off is remembered per project
// (STEP-4-PLAN L1, 4d, G70; DESIGN §9). Pure: no `$`, no imports, no filesystem or symlink resolution.
// Rules (test/mod-lib/mode-key.test.ts), in this order:
//  1. gitRoot is the raw stdout of `git rev-parse --show-toplevel` (the caller runs it), or null.
//  2. Trim trailing whitespace and newlines from gitRoot. If it is null or now empty, use cwd
//     instead (a bare "\n" is no git root), trimmed the same way.
//  3. Remove every trailing `/`. If that leaves nothing, the path is the filesystem root `/`.
//  4. Spaces inside the path are kept.
//  5. The key is `mode:` + that path; never `mode:` alone.

export function modeKey(gitRoot: string | null, cwd: string): string {
  let path: string
  if (gitRoot === null) {
    path = cwd
  } else {
    const trimmed = gitRoot.replace(/[\s]+$/, '')
    if (trimmed === '') {
      path = cwd
    } else {
      path = trimmed
    }
  }
  // Trim trailing whitespace/newlines from cwd as well (rule 2: "trimmed the same way")
  path = path.replace(/[\s]+$/, '')
  // Remove every trailing `/`
  path = path.replace(/\/+$/, '')
  // If that leaves nothing, the path is the filesystem root `/`
  if (path === '') {
    path = '/'
  }
  return 'mode:' + path
}
