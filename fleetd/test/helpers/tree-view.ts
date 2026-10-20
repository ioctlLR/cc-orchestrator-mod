// fsTreeView(): an fs-backed TreeView for 5b's tests (the git-backed one over the snapshot
// tree is step 2).
//
// The view snapshots the directory eagerly: at construction it walks `dir` and records, per
// file (paths relative to `dir`, '/'-separated), a blob id and, for a text file, its line
// count. Later writes to `dir` change nothing the view reports, so a test can edit files and
// take a second view with fsTreeView(dir, rev2, history) for the "changed since cited" case.
//
// Rules this view keeps, which the validator may rely on:
// - blob(path): the blob id (sha1 of git's "blob <len>\0<content>", the same id git gives),
//   or null when the path is absent, a directory, a symlink, or escapes the root (`..`,
//   absolute).
// - Symlinks are skipped: the view holds no entry for them. Git differs: it stores a symlink
//   as a mode-120000 blob holding the target text, so step 2's git-backed view will report a
//   blob (and a one-line text) for one. No 5b test cites a symlink inside the worktree.
// - lineCount(path): null when absent or not text. Text = no NUL byte in the first 8000
//   bytes (git's binary check, which looks at that prefix only).
//   Git-style counting: "a\nb\n" → 2, "a\nb" → 2, "" → 0.
// - blobAt(rev, path): the blob id of path in the view registered under rev in the same
//   history, or null when absent there or the rev is unknown. This extends §2.5's TreeView:
//   manifest() gets only the current view and a Citation carries only `rev`, so the blob at
//   `rev` has to come from the view; step 2's git-backed view answers it with `rev:path`.
//
// Every view registers itself in its history (one per test unless passed explicitly), so
// fsTreeView(dir, 'rev-b', a.history).blobAt('rev-a', p) sees the first view's blob.

import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, normalize, sep } from 'node:path';

interface Entry { blob: string; lines: number | null }

export class TreeHistory {
  readonly revs = new Map<string, Map<string, Entry>>();
}

// Structurally the TreeView of src/policy/citations.ts (declared here so the helper stands alone).
export interface FsTreeView {
  readonly rev: string;
  lineCount(path: string): number | null;
  blob(path: string): string | null;
  blobAt(rev: string, path: string): string | null;
  readonly history: TreeHistory;
  readonly root: string;
}

export function blobId(content: Uint8Array): string {
  return createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');
}

export function countLines(content: Uint8Array): number | null {
  if (content.subarray(0, 8000).includes(0)) return null;
  if (content.length === 0) return 0;
  let n = 0;
  for (const b of content) if (b === 0x0a) n++;
  return content[content.length - 1] === 0x0a ? n : n + 1;
}

function walk(root: string, rel: string, out: Map<string, Entry>): void {
  for (const name of readdirSync(join(root, rel))) {
    const relPath = rel === '' ? name : `${rel}/${name}`;
    const abs = join(root, relPath);
    const st = lstatSync(abs);
    if (st.isDirectory()) walk(root, relPath, out);
    else if (st.isFile()) {
      const content = readFileSync(abs);
      out.set(relPath, { blob: blobId(content), lines: countLines(content) });
    }
  }
}

function key(path: string): string | null {
  if (path === '' || isAbsolute(path)) return null;
  const n = normalize(path).split(sep).join('/');
  if (n === '..' || n.startsWith('../') || n === '.') return null;
  return n;
}

export function fsTreeView(dir: string, rev: string, history: TreeHistory = new TreeHistory()): FsTreeView {
  const files = new Map<string, Entry>();
  walk(dir, '', files);
  history.revs.set(rev, files);
  const lookup = (m: Map<string, Entry> | undefined, path: string): Entry | undefined => {
    const k = key(path);
    return k === null || m === undefined ? undefined : m.get(k);
  };
  return {
    rev,
    root: dir,
    history,
    lineCount: (path) => lookup(files, path)?.lines ?? null,
    blob: (path) => lookup(files, path)?.blob ?? null,
    blobAt: (r, path) => lookup(history.revs.get(r), path)?.blob ?? null,
  };
}
