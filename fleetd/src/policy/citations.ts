// Citation validator (5b): DESIGN.md §4a "Citations and the exchange dir", STEP-1-PLAN.md §2.5.
//
// validate() pins ctx.tree.rev on every citation (the inputs are not mutated) and refuses the
// first problem it finds: an empty or over-cap header, a group with no citations, a path
// outside the worktree tree, the artifact dir or, when ctx.exchangeDir is given, the session's exchange dir
// (what the agent was handed; the owner's ruling, 2026-11-05) (each dir is checked by
// fs.realpathSync of both sides, so a symlink under it cannot escape), a missing file, and
// out-of-bounds lines/seconds/region. manifest() renders the groups as headers followed by
// one line per citation — the path as cited, its line ranges, the note and the current line
// count — never file content, marking "changed since cited" where the current blob differs
// from the blob at the citation's rev (artifact-dir citations are never marked), and "rev gone" where
// the view says it does not hold that rev (hasRev, G272: a pinned tree has no ref and can be pruned).

import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, normalize, sep } from 'node:path';
import type { Citation, CitationGroup } from '../domain.ts';

export interface TreeView {
  rev: string;
  lineCount(path: string): number | null;   // null: absent or not text
  blob(path: string): string | null;
  blobAt(rev: string, path: string): string | null;   // null: absent at rev, unknown rev, or an absolute path
  /**
   * G272: whether the view holds `rev` (the git view: `rev` and each pinned rev it loaded). A view that has it
   * lets manifest() mark a citation whose rev is gone (pruned) "rev gone"; a view without it marks nothing.
   */
  hasRev?(rev: string): boolean;
}

export interface CitationValidator {
  validate(groups: CitationGroup[], ctx: { tree: TreeView; artifactDir: string; exchangeDir?: string; headerWords: number; required: boolean }):
    { ok: true; pinned: CitationGroup[] } | { ok: false; reason: string };
  manifest(groups: CitationGroup[], current: TreeView): string;
}

type Result = { ok: true; pinned: CitationGroup[] } | { ok: false; reason: string };

// Git-style line counting: "a\nb\n" → 2, "a\nb" → 2, "" → 0; null when not text (NUL in the
// first 8000 bytes, git's binary check). Shared with git/tree-view.ts.
export function countLines(content: Uint8Array): number | null {
  const b = Buffer.from(content.buffer, content.byteOffset, content.byteLength);
  if (b.subarray(0, 8000).includes(0)) return null;
  if (b.length === 0) return 0;
  let n = 0;
  for (let i = b.indexOf(0x0a); i >= 0; i = b.indexOf(0x0a, i + 1)) n++;
  return b[b.length - 1] === 0x0a ? n : n + 1;
}

/** The largest artifact-dir file whose lines are counted (the git view's cap): a larger one is citable whole only. */
export const ARTIFACT_COUNT_CAP_BYTES = 16 * 1024 * 1024;

/**
 * An artifact-dir file read safely (as exchange/dirs.ts copies one): opened O_NOFOLLOW | O_NONBLOCK, so a
 * symlink is refused and a FIFO never blocks; fstat must say a regular file; over `cap` bytes it is not read.
 */
type FileRead = { kind: 'file'; lines: number | null } | { kind: 'big' } | { kind: 'none' };
function readArtifactFile(p: string, cap = ARTIFACT_COUNT_CAP_BYTES): FileRead {
  let fd: number;
  try {
    fd = openSync(p, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return { kind: 'none' };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { kind: 'none' };
    if (st.size > cap) return { kind: 'big' };
    const buf = Buffer.allocUnsafe(st.size + 1);
    let n = 0;
    for (;;) {
      const r = readSync(fd, buf, n, buf.length - n, null);
      if (r === 0) break;
      n += r;
      if (n > st.size) return { kind: 'big' };   // it grew while read
    }
    return { kind: 'file', lines: countLines(buf.subarray(0, n)) };
  } catch {
    return { kind: 'none' };
  } finally {
    closeSync(fd);
  }
}

/**
 * Control characters (C0, DEL, C1, the Unicode line and paragraph separators) as visible escapes, so a header,
 * path or note renders on its own line and cannot forge another (7a review).
 */
export function escapeControls(s: string): string {
  return s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (c) => {
    const code = c.charCodeAt(0);
    return code === 0x0a ? '\\n' : code === 0x0d ? '\\r' : code === 0x09 ? '\\t'
      : `\\u${code.toString(16).padStart(4, '0')}`;
  });
}

function wordCount(header: string): number {
  return header.trim().split(/\s+/).filter((w) => w !== '').length;
}

// A pinned citation has exactly the agent's fields plus rev (no added undefined-valued keys).
function pin(c: Citation, rev: string): Citation {
  const out: Citation = { path: c.path, rev };
  if (c.lines !== undefined) out.lines = c.lines;
  if (c.seconds !== undefined) out.seconds = c.seconds;
  if (c.region !== undefined) out.region = c.region;
  if (c.note !== undefined) out.note = c.note;
  return out;
}

// One reason when the citation's ranges fail, else null. lineCount is null for a binary file.
function rangeReason(c: Citation, lineCount: number | null, p: string): string | null {
  const kinds = [c.lines, c.seconds, c.region].filter((x) => x !== undefined).length;
  if (kinds > 1) return `citation "${p}" carries more than one of lines, seconds and region`;
  if (c.lines !== undefined) {
    if (lineCount === null) return `citation "${p}" is not a text file and cannot be cited by lines`;
    for (const [from, to] of c.lines) {
      if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || from > to || to > lineCount)
        return `citation "${p}" has a line range [${from}, ${to}] out of bounds of ${lineCount} lines`;
    }
  }
  if (c.seconds !== undefined) {
    for (const [from, to] of c.seconds) {
      if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || from >= to)
        return `citation "${p}" has an audio range [${from}, ${to}] out of bounds`;
    }
  }
  if (c.region !== undefined) {
    const rg = c.region;
    if (rg.length !== 4 || !rg.every((x) => Number.isFinite(x) && x >= 0 && x <= 1))
      return `citation "${p}" has a region that is not four finite fractions in [0,1]`;
    const [x0, y0, x1, y1] = rg;
    if (x0 >= x1 || y0 >= y1) return `citation "${p}" has a region with x0 >= x1 or y0 >= y1`;
  }
  return null;
}

export function createCitationValidator(): CitationValidator {
  function validate(groups: CitationGroup[], ctx: { tree: TreeView; artifactDir: string; exchangeDir?: string; headerWords: number; required: boolean }): Result {
    if (groups.length === 0) {
      return ctx.required
        ? { ok: false, reason: 'citations are required for this tool and none were given' }
        : { ok: true, pinned: [] };
    }
    // Absolute citations may name the agent's own artifact dir or, owner's ruling 2026-11-05 (3l L2), what it was
    // handed: the files fleetd delivered into its session's exchange dir.
    const roots = [ctx.artifactDir, ...(ctx.exchangeDir !== undefined ? [ctx.exchangeDir] : [])]
      .map((d) => ({ dir: d, lexical: normalize(d).replace(/(.)\/+$/, '$1'), real: null as string | null }));
    const OUTSIDE = ctx.exchangeDir !== undefined ? 'outside the worktree, the artifact dir and the exchange dir' : 'outside the worktree and artifact dir';
    const NOT_FILE = ctx.exchangeDir !== undefined ? 'not a file in the artifact dir or the exchange dir' : 'not a file in the artifact dir';
    const pinned: CitationGroup[] = [];
    for (let gi = 0; gi < groups.length; gi++) {
      const g = groups[gi]!;
      const n = gi + 1;
      const words = wordCount(g.header);
      if (words === 0) return { ok: false, reason: `group ${n} has an empty header` };
      if (words > ctx.headerWords)
        return { ok: false, reason: `header of group ${n} has ${words} words, the cap is ${ctx.headerWords}` };
      if (g.citations.length === 0) return { ok: false, reason: `group ${n} has no citations` };
      const pc: Citation[] = [];
      // 3c: a citation's failure names its group, so a reason over many groups (a card list) points at one.
      const bad = (reason: string): Result => ({ ok: false, reason: `group ${n}: ${reason}` });
      for (const c of g.citations) {
        const p = c.path;
        let lineCount: number | null;
        if (isAbsolute(p)) {
          // Absolute: must lie under one of the roots (segment boundary, after normalizing) and, by realpath,
          // under that same root, so a symlink under it cannot point out of it.
          const norm = normalize(p);
          const root = roots.find((r) => norm === r.lexical || norm.startsWith(r.lexical + sep));
          if (root === undefined) return bad(`citation path "${p}" is ${OUTSIDE}`);
          let real: string;
          try {
            root.real ??= realpathSync(root.dir);
            real = realpathSync(p);
          } catch {
            return bad(`citation path "${p}" is ${NOT_FILE}`);
          }
          if (real !== root.real && !real.startsWith(root.real + sep))
            return bad(`citation path "${p}" is ${OUTSIDE}`);
          const read = readArtifactFile(real);
          if (read.kind === 'none') return bad(`citation path "${p}" is ${NOT_FILE}`);
          if (read.kind === 'big' && c.lines !== undefined) {
            return bad(`citation path "${p}" is over ${ARTIFACT_COUNT_CAP_BYTES} bytes and cannot be cited by lines`);
          }
          lineCount = read.kind === 'file' ? read.lines : null;
        } else {
          // Relative: the worktree tree, normalized; one that escapes it is outside.
          const norm = normalize(p);
          if (norm === '..' || norm.startsWith('../'))
            return bad(`citation path "${p}" is ${OUTSIDE}`);
          if (ctx.tree.blob(norm) === null)
            return bad(`citation path "${p}" is not in the tree`);
          lineCount = ctx.tree.lineCount(norm);
        }
        const rr = rangeReason(c, lineCount, p);
        if (rr !== null) return bad(rr);
        pc.push(pin(c, ctx.tree.rev));
      }
      pinned.push({ header: g.header, citations: pc });
    }
    return { ok: true, pinned };
  }

  function manifest(groups: CitationGroup[], current: TreeView): string {
    const out: string[] = [];
    for (const g of groups) {
      out.push(escapeControls(g.header));
      for (const c of g.citations) {
        const parts: string[] = [escapeControls(c.path)];
        if (c.lines !== undefined) parts.push(c.lines.map(([a, b]) => `${a}-${b}`).join(' '));
        if (c.note !== undefined) parts.push(`— ${escapeControls(c.note)}`);
        let lineCount: number | null;
        let changed = false;
        let revGone = false;
        if (isAbsolute(c.path)) {
          // Artifact-dir citation: line count from disk (read safely, capped), never marked changed.
          const read = readArtifactFile(c.path);
          lineCount = read.kind === 'file' ? read.lines : null;
        } else {
          lineCount = current.lineCount(c.path);
          const rev = c.rev ?? current.rev;
          if (current.hasRev !== undefined && !current.hasRev(rev)) {
            revGone = true;   // G272: the pinned tree was pruned; whether the file changed is unknown
          } else {
            const atRev = current.blobAt(rev, c.path);
            changed = atRev !== null && current.blob(c.path) !== atRev;   // gone counts as changed
          }
        }
        if (lineCount !== null) parts.push(`(${lineCount} lines)`);
        if (changed) parts.push('[changed since cited]');
        if (revGone) parts.push('[rev gone]');
        out.push(parts.join(' '));
      }
    }
    return out.join('\n');
  }

  return { validate, manifest };
}
