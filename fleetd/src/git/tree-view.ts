// tree-view: the git-backed TreeView (STEP-2-PLAN §2.3 `gitTreeView`, §3 7a; DESIGN §4a Citations "Out",
// "No translation"; §4 Commits and snapshots; G43 as amended by G98; G270–G272). The rules are pinned in
// the header of test/git/tree-view.test.ts (T1–T13); in short:
//
// - The factory is async and eager (G270): TreeView's methods are synchronous and every git goes through
//   run.ts's git(), so it loads each tree's listing (`ls-tree -r -l -z`, sizes included) and the line counts
//   it needs (`cat-file --batch`, in batches of at most CAT_FILE_BATCH_BYTES of listed size, output kept as
//   bytes: never one string) up front; the view answers from memory and spawns nothing.
// - Only regular blobs (100644, 100755) are in the view; symlinks, gitlinks and directories are absent.
//   A name that is not UTF-8 is left out (2c leaves such names out of gate trees, so none is citable).
// - blob() never reads content (sizes come from the listing); lines are counted only for a blob of at most
//   capBytes, and with o.paths only for those paths. Binary = a NUL in the first 8000 bytes.
// - blobAt(r, p) answers for r ∈ {rev, ...o.revs} as given; an o.revs entry naming no tree is skipped
//   (a pruned pin, G272) and hasRev() says so; a `rev` naming no tree rejects.
// - Lookups normalize as the fs helper does (test/helpers/tree-view.ts's key()).
//
// treeAtCall is the view over the tree buildTree writes for the task's root at the call (snapshots'
// treeHash: write-tree, no ref), and gateTree the gate's tree dep: that view, counting the call's cited
// worktree-relative paths only.

import { isAbsolute, posix } from 'node:path';
import type { TaskId } from '../domain.ts';
import type { AttemptRef } from '../policy/gate.ts';
import { countLines, type TreeView } from '../policy/citations.ts';
import type { ToolCall } from '../policy/evaluate.ts';
import type { Store } from '../store/store.ts';
import { git, type GitEnv } from './run.ts';
import type { Snapshots } from './snapshots.ts';
import type { Worktrees } from './worktrees.ts';

export interface TreeViewOptions {
  /** Trees blobAt answers for besides `rev` (the citations' pinned revs). */
  revs?: string[];
  /** Count lines for these paths only (as cited; normalized like lookups). */
  paths?: string[];
  /** Default TREE_VIEW_CAP_BYTES. */
  capBytes?: number;
}

/** The largest blob whose lines are counted (G271; ARTIFACT_MAX_BYTES's value): a larger one is citable whole only. */
export const TREE_VIEW_CAP_BYTES = 16 * 1024 * 1024;

export interface TreeDeps { store: Store; snapshots: Pick<Snapshots, 'treeHash'>; worktrees: Pick<Worktrees, 'envFor'> }

interface Entry { oid: string; size: number }

// ignoreBOM: a name that starts with U+FEFF keeps it (exact names, T7).
const strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** The fs helper's lookup key: null for '', '.', an absolute path or one escaping by '..'; else posix-normalized. */
function key(p: string): string | null {
  if (p === '' || isAbsolute(p)) return null;
  const n = posix.normalize(p);
  if (n === '..' || n.startsWith('../') || n === '.') return null;
  return n;
}

/** A rev git may be asked about: non-empty, never an option, no whitespace or control characters. */
const usableRev = (rev: string): boolean => rev !== '' && !rev.startsWith('-') && !/[\s\0-\x1f\x7f]/.test(rev);

/** The regular blobs of the tree `rev` names, by path; undefined when it names no tree. */
async function listing(e: GitEnv, rev: string): Promise<Map<string, Entry> | undefined> {
  if (!usableRev(rev)) return undefined;
  const r = await git(e, ['ls-tree', '-r', '-l', '-z', '--full-tree', '--end-of-options', rev], { okCodes: [0, 128], bytesOnly: true });
  if (r.code !== 0) return undefined;
  const out = new Map<string, Entry>();
  let at = 0;
  const buf = r.bytes;
  while (at < buf.length) {
    let end = buf.indexOf(0, at);
    if (end < 0) end = buf.length;
    const rec = buf.subarray(at, end);
    at = end + 1;
    const tab = rec.indexOf(0x09);
    if (tab < 0) continue;
    const [mode = '', type = '', oid = '', size = ''] = rec.toString('latin1', 0, tab).split(' ').filter((x) => x !== '');
    if (type !== 'blob' || (mode !== '100644' && mode !== '100755')) continue;
    let name: string;
    try {
      name = strict.decode(rec.subarray(tab + 1));
    } catch {
      continue;   // not UTF-8: not citable (open)
    }
    out.set(name, { oid, size: Number(size) });
  }
  return out;
}

/** The most blob bytes one `cat-file --batch` is asked for: its output is held whole (run.ts collects it). */
export const CAT_FILE_BATCH_BYTES = 64 * 1024 * 1024;

/**
 * Line counts by oid: the blobs (each of at most the view's cap) in batches of at most CAT_FILE_BATCH_BYTES by
 * their listed sizes, one `cat-file --batch` each, so no one command's output grows past that.
 */
async function lineCounts(e: GitEnv, blobs: Entry[]): Promise<Map<string, number | null>> {
  const got = new Map<string, number | null>();
  const seen = new Set<string>();
  let batch: string[] = [];
  let bytes = 0;
  for (const b of blobs) {
    if (seen.has(b.oid)) continue;
    seen.add(b.oid);
    if (batch.length > 0 && bytes + b.size > CAT_FILE_BATCH_BYTES) {
      await countBatch(e, batch, got);
      batch = [];
      bytes = 0;
    }
    batch.push(b.oid);
    bytes += b.size;
  }
  if (batch.length > 0) await countBatch(e, batch, got);
  return got;
}

async function countBatch(e: GitEnv, want: string[], got: Map<string, number | null>): Promise<void> {
  const buf = (await git(e, ['cat-file', '--batch'], { input: want.map((o) => `${o}\n`).join(''), bytesOnly: true })).bytes;
  let at = 0;
  for (const oid of want) {
    const nl = buf.indexOf(0x0a, at);
    const header = nl < 0 ? '' : buf.toString('latin1', at, nl);
    const m = /^(\S+) blob (\d+)$/.exec(header);
    if (m === null || m[1] !== oid) throw new Error(`cat-file --batch: unexpected record ${JSON.stringify(header)} for ${oid}`);
    const end = nl + 1 + Number(m[2]);
    if (end >= buf.length || buf[end] !== 0x0a) throw new Error(`cat-file --batch: record ${oid} is cut short`);
    got.set(oid, countLines(buf.subarray(nl + 1, end)));
    at = end + 1;
  }
}

/** The view of the tree `rev` (a tree or commit id) names, with blobAt for o.revs; rejects when `rev` names no tree. */
export async function gitTreeView(e: GitEnv, rev: string, o: TreeViewOptions = {}): Promise<TreeView> {
  const files = await listing(e, rev);
  if (files === undefined) throw new Error(`tree view: ${JSON.stringify(rev)} names no tree in ${e.gitDir}`);
  const trees = new Map<string, Map<string, Entry>>([[rev, files]]);
  for (const r of o.revs ?? []) {
    if (trees.has(r)) continue;
    const t = await listing(e, r);
    if (t !== undefined) trees.set(r, t);   // a rev naming no tree (pruned) is skipped, never a rejection
  }
  const cap = o.capBytes ?? TREE_VIEW_CAP_BYTES;
  const counted = o.paths === undefined ? undefined : new Set(o.paths.map(key).filter((k): k is string => k !== null));
  const toCount = [...files].filter(([p, x]) => x.size <= cap && (counted === undefined || counted.has(p)));
  const byOid = await lineCounts(e, toCount.map(([, x]) => x));
  const lines = new Map<string, number | null>(toCount.map(([p, x]) => [p, byOid.get(x.oid) ?? null]));
  const at = (m: Map<string, Entry> | undefined, p: string): Entry | undefined => {
    const k = key(p);
    return k === null || m === undefined ? undefined : m.get(k);
  };
  return {
    rev,
    blob: (p) => at(files, p)?.oid ?? null,
    lineCount: (p) => {
      const k = key(p);
      return k === null ? null : lines.get(k) ?? null;
    },
    blobAt: (r, p) => at(trees.get(r), p)?.oid ?? null,
    hasRev: (r) => trees.has(r),
  };
}

/** The view over the tree written for `task`'s pipeline root now (write-tree, no ref): what a result-tool call cites. */
export async function treeAtCall(d: TreeDeps, task: TaskId, o: TreeViewOptions = {}): Promise<TreeView> {
  const row = d.store.tasks.get(task);
  if (row === undefined) throw new Error(`tree view: unknown task ${task}`);
  const tree = await d.snapshots.treeHash(row.root);
  return gitTreeView(d.worktrees.envFor(row.root), tree, o);
}

/** The worktree-relative paths a call's input.citations name (malformed input is skipped: the validator refuses it). */
function citedPaths(call: ToolCall): string[] {
  const out: string[] = [];
  const groups = (call.input as { citations?: unknown }).citations;
  if (!Array.isArray(groups)) return out;
  for (const g of groups) {
    const cs = (g as { citations?: unknown } | null)?.citations;
    if (!Array.isArray(cs)) continue;
    for (const c of cs) {
      const p = (c as { path?: unknown } | null)?.path;
      if (typeof p === 'string' && !isAbsolute(p)) out.push(p);
    }
  }
  return out;
}

/** The gate's tree dep (G270): the call's tree for ref.task, counting lines for exactly the cited relative paths. */
export function gateTree(d: TreeDeps): (ref: AttemptRef, call: ToolCall) => Promise<TreeView> {
  return (ref, call) => treeAtCall(d, ref.task, { paths: citedPaths(call) });
}
