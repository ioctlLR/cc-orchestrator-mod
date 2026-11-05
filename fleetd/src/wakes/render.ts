// The plain digest renderer (STEP-4-PLAN §3 F1; DESIGN §7; G65, G87, G102). Pure. Step 3's Haiku text
// (3j, digester.ts) is prepared off the poll and served in its place; this stays the fallback, and the
// Haiku input's lines (digest-input.ts). The rules are pinned in the header of test/wakes/render.test.ts.

import type { DigestChange } from '../store/wakes.ts';
import type { TaskId, TaskState } from '../domain.ts';

/** G65 (the mod's own turn cap is 8 KiB, L1). */
export const RENDER_CAP_BYTES = 2048;

/** The states a digest tells: outcomes, and waits on a person (G102). */
export const DIGEST_STATES: ReadonlySet<TaskState> = new Set<TaskState>([
  'done', 'failed', 'dep-failed', 'cancelled', 'needs-input', 'needs-approval', 'escalated',
]);

export interface RenderedDigest {
  text: string;
  roots: TaskId[];
  /** The event id the digest accounts for: the queue moves the key's cursor exactly there. */
  through: number;
}

const bytes = (s: string): number => Buffer.byteLength(s, 'utf8');

/** `s` cut to at most `max` UTF-8 bytes on a code point boundary. */
function cutBytes(s: string, max: number): string {
  if (bytes(s) <= max) return s;
  let out = '';
  let used = 0;
  for (const ch of s) {
    const b = bytes(ch);
    if (used + b > max) break;
    out += ch;
    used += b;
  }
  return out;
}

/** One change's line: root, node, state, then the reason (flattened to one line). */
function line(c: DigestChange): string {
  const head = c.node === '@root' ? `pipeline ${c.root}: ${c.to}` : `pipeline ${c.root}, ${c.node}: ${c.to}`;
  const reason = c.reason === null ? '' : c.reason.replace(/\s*[\r\n]+\s*/g, ' ').trim();
  return reason === '' ? head : `${head} — ${reason}`;
}

const countLine = (n: number): string => `and ${n} more to follow`;

/** Render changes (in event order) as a digest; null when none is told. */
export function renderDigest(changes: readonly DigestChange[], capBytes: number = RENDER_CAP_BYTES): RenderedDigest | null {
  const told = changes.filter((c) => DIGEST_STATES.has(c.to));
  if (told.length === 0) return null;
  const lines = told.map(line);
  const rootsOf = (cs: readonly DigestChange[]) => [...new Set(cs.map((c) => c.root))].sort((a, b) => a - b);
  const last = changes[changes.length - 1]!.event;

  const full = lines.join('\n');
  if (bytes(full) <= capBytes) return { text: full, roots: rootsOf(told), through: last };
  if (told.length === 1) return { text: cutBytes(full, capBytes), roots: rootsOf(told), through: last };

  // Over the cap: keep the oldest lines whole within the budget left after the widest count line.
  const budget = Math.max(0, capBytes - bytes('\n' + countLine(told.length)));
  let kept = 0;
  let used = 0;
  for (const l of lines) {
    const add = bytes(l) + (kept > 0 ? 1 : 0);
    if (used + add > budget) break;
    kept++;
    used += add;
  }
  const keptLines = kept > 0 ? lines.slice(0, kept) : [cutBytes(lines[0]!, budget)];
  kept = Math.max(kept, 1);
  const text = cutBytes(`${keptLines.join('\n')}\n${countLine(told.length - kept)}`, capBytes);
  return { text, roots: rootsOf(told.slice(0, kept)), through: told[kept - 1]!.event };
}
