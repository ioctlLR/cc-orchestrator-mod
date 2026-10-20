// Citation validator (5b): DESIGN.md §4a "Citations and the exchange dir", STEP-1-PLAN.md §2.5.
//
// validate() pins ctx.tree.rev on every citation (the inputs are not mutated) and refuses the
// first problem it finds: an empty or over-cap header, a group with no citations, a path
// outside the worktree tree or the artifact dir (the artifact dir is checked by
// fs.realpathSync of both sides, so a symlink under it cannot escape), a missing file, and
// out-of-bounds lines/seconds/region. manifest() renders the groups as headers followed by
// one line per citation — the path as cited, its line ranges, the note and the current line
// count — never file content, marking "changed since cited" where the current blob differs
// from the blob at the citation's rev (artifact-dir citations are never marked).

import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, normalize, sep } from 'node:path';
import type { Citation, CitationGroup } from '../domain.ts';

export interface TreeView {
  rev: string;
  lineCount(path: string): number | null;   // null: absent or not text
  blob(path: string): string | null;
  blobAt(rev: string, path: string): string | null;   // null: absent at rev, unknown rev, or an absolute path
}

export interface CitationValidator {
  validate(groups: CitationGroup[], ctx: { tree: TreeView; artifactDir: string; headerWords: number; required: boolean }):
    { ok: true; pinned: CitationGroup[] } | { ok: false; reason: string };
  manifest(groups: CitationGroup[], current: TreeView): string;
}

type Result = { ok: true; pinned: CitationGroup[] } | { ok: false; reason: string };

// Git-style line counting: "a\nb\n" → 2, "a\nb" → 2, "" → 0; null when not text (NUL in the
// first 8000 bytes, git's binary check).
function countLines(content: Uint8Array): number | null {
  if (content.subarray(0, 8000).includes(0)) return null;
  if (content.length === 0) return 0;
  let n = 0;
  for (const b of content) if (b === 0x0a) n++;
  return content[content.length - 1] === 0x0a ? n : n + 1;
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
  function validate(groups: CitationGroup[], ctx: { tree: TreeView; artifactDir: string; headerWords: number; required: boolean }): Result {
    if (groups.length === 0) {
      return ctx.required
        ? { ok: false, reason: 'citations are required for this tool and none were given' }
        : { ok: true, pinned: [] };
    }
    const art = normalize(ctx.artifactDir).replace(/(.)\/+$/, '$1'); // no trailing separator
    let realArt: string | null = null;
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
      for (const c of g.citations) {
        const p = c.path;
        let lineCount: number | null;
        if (isAbsolute(p)) {
          // Absolute: must lie under artifactDir (segment boundary, after normalizing) and,
          // by realpath, so a symlink under it cannot point out of it.
          const norm = normalize(p);
          if (norm !== art && !norm.startsWith(art + sep))
            return { ok: false, reason: `citation path "${p}" is outside the worktree and artifact dir` };
          let real: string;
          try {
            realArt ??= realpathSync(ctx.artifactDir);
            real = realpathSync(p);
          } catch {
            return { ok: false, reason: `citation path "${p}" is not a file in the artifact dir` };
          }
          if (real !== realArt && !real.startsWith(realArt + sep))
            return { ok: false, reason: `citation path "${p}" is outside the worktree and artifact dir` };
          let st;
          try { st = statSync(real); } catch {
            return { ok: false, reason: `citation path "${p}" is not a file in the artifact dir` };
          }
          if (!st.isFile()) return { ok: false, reason: `citation path "${p}" is not a file in the artifact dir` };
          lineCount = countLines(readFileSync(real));
        } else {
          // Relative: the worktree tree, normalized; one that escapes it is outside.
          const norm = normalize(p);
          if (norm === '..' || norm.startsWith('../'))
            return { ok: false, reason: `citation path "${p}" is outside the worktree and artifact dir` };
          if (ctx.tree.blob(norm) === null)
            return { ok: false, reason: `citation path "${p}" is not in the tree` };
          lineCount = ctx.tree.lineCount(norm);
        }
        const rr = rangeReason(c, lineCount, p);
        if (rr !== null) return { ok: false, reason: rr };
        pc.push(pin(c, ctx.tree.rev));
      }
      pinned.push({ header: g.header, citations: pc });
    }
    return { ok: true, pinned };
  }

  function manifest(groups: CitationGroup[], current: TreeView): string {
    const out: string[] = [];
    for (const g of groups) {
      out.push(g.header);
      for (const c of g.citations) {
        const parts: string[] = [c.path];
        if (c.lines !== undefined) parts.push(c.lines.map(([a, b]) => `${a}-${b}`).join(' '));
        if (c.note !== undefined) parts.push(`— ${c.note}`);
        let lineCount: number | null;
        let changed = false;
        if (isAbsolute(c.path)) {
          // Artifact-dir citation: line count from disk, never marked changed.
          try { lineCount = countLines(readFileSync(c.path)); } catch { lineCount = null; }
        } else {
          lineCount = current.lineCount(c.path);
          const atRev = current.blobAt(c.rev ?? current.rev, c.path);
          changed = atRev !== null && current.blob(c.path) !== atRev;   // gone counts as changed
        }
        if (lineCount !== null) parts.push(`(${lineCount} lines)`);
        if (changed) parts.push('[changed since cited]');
        out.push(parts.join(' '));
      }
    }
    return out.join('\n');
  }

  return { validate, manifest };
}
