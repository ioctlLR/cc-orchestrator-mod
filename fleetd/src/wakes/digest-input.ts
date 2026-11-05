// 3j: the Haiku digest's user turn (STEP-3-PLAN §3 3j; G488, G525). Pure: reads the store, writes nothing.
// The rules (DI1–DI8) are pinned in the header of test/wakes/digest-input.test.ts.

import type { Store } from '../store/store.ts';
import type { DigestChange } from '../store/wakes.ts';
import { DATA_CLOSE, DATA_OPEN, neutralize } from '../exchange/first-turn.ts';
import { escapeControls } from '../policy/citations.ts';
import { DIGEST_STATES, renderDigest } from './render.ts';

/** The plan's estimate (§3 3j). */
export const CHARS_PER_TOKEN = 4;

const CUT_LINE = '(and more: the rest was cut to fit)';
const CUT_INTRO = '(the quoted text below is cut to fit; and more was left out)';
/** A cut unit keeps at least this many characters of its quoted text, or it is dropped. */
const MIN_QUOTE = 16;

/** A unit: fleetd's lines before the fence (none for a plain line), and the fenced lines (none for a bare line). */
interface Unit { head: string[]; quoted: string[] | null; plain: boolean }

const lines = (u: Unit): string[] => (u.quoted === null ? u.head : [...u.head, DATA_OPEN, ...u.quoted, DATA_CLOSE]);
const size = (ls: readonly string[]): number => ls.reduce((n, l) => n + l.length + 1, 0);

/** Worker text as lines for a fence: each escaped, then neutralized (as first-turn.ts' fence). */
const quote = (text: string): string[] => text.split(/\r?\n/).map((l) => neutralize(escapeControls(l)));

/** The quoted lines cut to at most `max` characters (newlines counted), never half a surrogate pair. */
function cutQuoted(q: readonly string[], max: number): string[] {
  const s = q.join('\n').slice(0, max).replace(/[\uD800-\uDBFF]$/, '');
  return s.split('\n').map(neutralize);   // a cut line is re-checked for a lookalike
}

/**
 * `user` is the Haiku call's one user turn. `plainDropped`: a plain line (a told change) is missing from it, so the
 * digest would say less than the plain render (the digester then serves the plain render).
 */
export function digestInput(i: { changes: readonly DigestChange[]; store: Store; budgetTokens: number }): { user: string; plainDropped: boolean } {
  const told = i.changes.filter((c) => DIGEST_STATES.has(c.to));
  const plain = told.length === 0 ? [] : renderDigest(i.changes, Number.MAX_SAFE_INTEGER)!.text.split('\n');
  const units: Unit[] = plain.map((l, k) => (told[k]!.reason === null
    ? { head: [l], quoted: null, plain: true }
    // fleetd's head (`pipeline …, node: state`) outside the fence, so a cut never touches it; the plain line whole
    // (DI1) is the fenced text, since its reason is worker-written.
    : { head: [escapeControls(renderDigest([{ ...told[k]!, reason: null }])!.text)], quoted: quote(l), plain: true }));
  for (const id of new Set(told.map((c) => c.task))) {
    const h = i.store.tasks.get(id)?.handoff as { summary?: unknown } | null | undefined;
    if (h === null || typeof h !== 'object' || typeof h.summary !== 'string' || h.summary === '') continue;
    units.push({ head: [`task ${id}'s latest handoff summary:`], quoted: quote(h.summary), plain: false });
  }

  const budget = i.budgetTokens * CHARS_PER_TOKEN;
  const all = units.flatMap(lines);
  if (all.join('\n').length <= budget) return { user: all.join('\n'), plainDropped: false };

  // Over the budget: room is kept for CUT_LINE; plain lines first, each taken whole or cut only while the plain units
  // after it keep room for their least; a unit that cannot keep its head and MIN_QUOTE characters is dropped (a plain
  // one sets plainDropped), and the rest still tried.
  const avail = budget - (CUT_LINE.length + 1) + 1;   // +1: the first line has no newline before it
  const skeleton = (u: Unit): number => size([...u.head, CUT_INTRO, DATA_OPEN, DATA_CLOSE]);
  // The least a plain unit needs: whole, or cut to MIN_QUOTE.
  // A fenced plain line repeats its head: its minimum keeps MIN_QUOTE characters of the reason itself.
  const minQuote = (u: Unit): number => MIN_QUOTE + (u.plain ? u.head[0]!.length + ' — '.length : 0);
  const least = (u: Unit): number => Math.min(size(lines(u)), u.quoted === null ? Infinity : skeleton(u) + minQuote(u) + 1);
  const plainAfter = units.map((_, k) => units.slice(k + 1).filter((u) => u.plain).reduce((n, u) => n + least(u), 0));
  const out: string[] = [];
  let used = 0;
  let dropped = false;
  let plainDropped = false;
  for (const [k, u] of units.entries()) {
    const whole = lines(u);
    if (used + size(whole) + (u.plain ? plainAfter[k]! : 0) <= avail) { out.push(...whole); used += size(whole); continue; }
    const room = avail - used - skeleton(u) - (u.plain ? plainAfter[k]! : 0);
    if (u.quoted === null || room < minQuote(u) + 1) {
      dropped = true;
      if (u.plain) plainDropped = true;
      continue;
    }
    const cut = [...u.head, CUT_INTRO, DATA_OPEN, ...cutQuoted(u.quoted, room - 1), DATA_CLOSE];
    out.push(...cut);
    used += size(cut);
  }
  if (dropped) out.push(CUT_LINE);
  return { user: out.join('\n'), plainDropped };
}
