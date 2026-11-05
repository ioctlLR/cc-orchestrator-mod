// named-paths: a citation path's worktree key and the worktree paths a citation list names (G16, G195). A leaf
// module so gate-inputs.ts and first-turn.ts (which re-exports both) share it without an import cycle.

import { isAbsolute, posix } from 'node:path';
import type { CitationGroup } from '../domain.ts';

/** The fs helper's and the git view's lookup key: null for an absolute or escaping path. */
export function key(p: string): string | null {
  if (p === '' || isAbsolute(p)) return null;
  const n = posix.normalize(p);
  if (n === '..' || n.startsWith('../') || n === '.') return null;
  return n;
}

/** The distinct worktree-relative paths the card cites, normalized, in first-appearance order. */
export function namedPaths(card: CitationGroup[]): string[] {
  const out = new Set<string>();
  for (const g of card) for (const c of g.citations) {
    const k = key(c.path);
    if (k !== null) out.add(k);
  }
  return [...out];
}
