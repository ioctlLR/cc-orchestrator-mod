// L1 porcelain: parsing the git stdout 4f's push and fast-forward read (STEP-4-PLAN L1, 4f, G63,
// G68; DESIGN §2b, §4 Merge). Pure: strings in, values out, no imports; the caller runs git with
// $.process.run. Rules (test/mod-lib/porcelain.test.ts):
//  isClean (stdout of `git status --porcelain --untracked-files=no`):
//   1. Clean iff no line has a non-blank character. Any entry (staged or not) is dirty.
//  parseWorktrees (stdout of `git worktree list --porcelain -z`):
//   2. Split into records on the empty attribute (two NULs in a row); split each record on NUL.
//      Never split on newline or space: a path may hold either and is taken verbatim.
//   3. `worktree <path>` gives the path, `HEAD <sha>` the head, `branch refs/heads/<b>` the branch
//      (strip `refs/heads/` once). Every other attribute (`bare`, `detached`, `locked`,
//      `locked <reason>`, `prunable <reason>`, anything new) is ignored.
//   4. Return only records with a branch, in input order. Empty input → [].
//  worktreeFor:
//   5. The path of the record whose branch equals `branch` exactly (short name), else null.
//  parsePush (STDOUT of `git push --porcelain fleet refs/heads/<t>:refs/heads/<t>`):
//   6. Read stdout whatever the exit code (a rejected push exits 1 and still prints its line).
//   7. Do not trim lines: the flag is the first character and may be a space. A ref line is
//      `<flag>\t<src>:<dst>\t<summary>`; use the one whose dst is exactly `refs/heads/<branch>`.
//   8. Flag ' ' or '*' → pushed; '=' → up-to-date; '!' with summary `[rejected] (fetch first)` or
//      `[rejected] (non-fast-forward)` → behind; any other '!' or flag, or no line → failed.
//   9. reason = the text inside the summary's parentheses, else null.
//  (No branchOf: nothing in 4c–4f needs the cwd's current branch; 4f uses worktreeFor.)

export function isClean(statusStdout: string): boolean {
  return statusStdout.trim() === ''
}

/** A checkout with a branch; `branch` is the short name (no refs/heads/). */
export type Worktree = { path: string; head: string; branch: string }

export function parseWorktrees(listStdout: string): Worktree[] {
  // Records are separated by an empty attribute (two NULs in a row); attributes end in one NUL.
  // Never split on newline or space: a path may hold either and is taken verbatim.
  const records: string[][] = []
  let cur: string[] = []
  for (const token of listStdout.split('\u0000')) {
    if (token === '') {
      if (cur.length > 0) records.push(cur)
      cur = []
    } else cur.push(token)
  }
  if (cur.length > 0) records.push(cur)
  const out: Worktree[] = []
  for (const attrs of records) {
    let path = ''
    let head = ''
    let branch: string | null = null
    for (const attr of attrs) {
      if (attr.startsWith('worktree ')) path = attr.slice('worktree '.length)
      else if (attr.startsWith('HEAD ')) head = attr.slice('HEAD '.length)
      else if (attr.startsWith('branch refs/heads/')) branch = attr.slice('branch refs/heads/'.length)
      // bare, detached, locked [reason], prunable [reason], anything new: ignored
    }
    if (branch !== null) out.push({ path, head, branch })
  }
  return out
}

export function worktreeFor(listStdout: string, branch: string): string | null {
  for (const wt of parseWorktrees(listStdout)) if (wt.branch === branch) return wt.path
  return null
}

export type PushOutcome = { outcome: 'pushed' | 'up-to-date' | 'behind' | 'failed'; reason: string | null }

export function parsePush(pushStdout: string, branch: string): PushOutcome {
  // Read stdout whatever the exit code. Do not trim lines: the flag is the first character and
  // may be a space (a plain fast-forward). A ref line is `<flag>\t<src>:<dst>\t<summary>`.
  const dst = `refs/heads/${branch}`
  for (const line of pushStdout.split('\n')) {
    const tab = line.indexOf('\t')
    const tab2 = tab < 1 ? -1 : line.indexOf('\t', tab + 1)
    if (tab2 < 0) continue
    const srcdst = line.slice(tab + 1, tab2)
    const summary = line.slice(tab2 + 1)
    const colon = srcdst.indexOf(':')
    if (colon < 0 || srcdst.slice(colon + 1) !== dst) continue
    const flag = line[0]
    const reason = summary.match(/\(([^)]*)\)/)?.[1] ?? null
    if (flag === ' ' || flag === '*') return { outcome: 'pushed', reason: null }
    if (flag === '=') return { outcome: 'up-to-date', reason: null }
    if (flag === '!' && (summary === '[rejected] (fetch first)' || summary === '[rejected] (non-fast-forward)'))
      return { outcome: 'behind', reason }
    return { outcome: 'failed', reason }
  }
  return { outcome: 'failed', reason: null }
}
