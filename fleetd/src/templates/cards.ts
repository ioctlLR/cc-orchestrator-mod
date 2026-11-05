// Sub-item 3c: the cards[] validator (STEP-3-PLAN §2 3c, §3 3c; DESIGN §4 Templates "Nodes declare named artifacts",
// §6 Prose and guards; G471, G475, G508). The rules are pinned in test/templates/cards.test.ts's header (C1–C8); the
// gate runs it at a card writer's done handoff (policy/gate.ts, rule gate.out-artifact). 3h adds checkDelta here.

import { isAbsolute, normalize } from 'node:path';
import type { CitationGroup } from '../domain.ts';

export interface CardItem { input: CitationGroup[]; deps?: number[] }
export type CardsCheck = { ok: true; items: CardItem[] } | { ok: false; reason: string };
export type GroupsValidate = (g: CitationGroup[]) => { ok: true } | { ok: false; reason: string };

/** The longest reason returned: it goes back to the worker and into tool_calls (C7). */
export const REASON_MAX = 2000;

const ITEM_KEYS = new Set(['input', 'deps']);
const GROUP_KEYS = new Set(['header', 'citations']);
const CITATION_KEYS = new Set(['path', 'lines', 'seconds', 'region', 'note']);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const cut = (s: string): string => (s.length > REASON_MAX ? `${s.slice(0, REASON_MAX - 3)}...` : s);
const short = (s: string): string => (s.length > 80 ? `${s.slice(0, 77)}...` : s);
const unknownKey = (v: Record<string, unknown>, keys: Set<string>): string | undefined => Object.keys(v).find((k) => !keys.has(k));
const pairs = (v: unknown): boolean =>
  Array.isArray(v) && v.every((p) => Array.isArray(p) && p.length === 2 && p.every((x) => typeof x === 'number'));

/** Why `v` is not a citation list in the mod's schema exactly (mod/hooks/lib/agent-schemas.ts), or undefined. */
function shapeError(v: unknown): string | undefined {
  if (!Array.isArray(v) || v.length === 0) return 'its input must be a non-empty list of citation groups';
  for (let gi = 0; gi < v.length; gi++) {
    const g: unknown = v[gi];
    const n = gi + 1;
    if (!isObj(g)) return `group ${n} is not an object`;
    const gk = unknownKey(g, GROUP_KEYS);
    if (gk !== undefined) return `group ${n} has an unknown key "${short(gk)}"`;
    if (typeof g.header !== 'string' || g.header === '') return `group ${n} needs a non-empty header`;
    if (!Array.isArray(g.citations) || g.citations.length === 0) return `group ${n} needs a non-empty list of citations`;
    for (let ci = 0; ci < g.citations.length; ci++) {
      const c: unknown = g.citations[ci];
      const at = `group ${n} citation ${ci + 1}`;
      if (!isObj(c)) return `${at} is not an object`;
      const ck = unknownKey(c, CITATION_KEYS);
      if (ck !== undefined) return `${at} has an unknown key "${short(ck)}" (a citation holds path, lines, seconds, region, note)`;
      if (typeof c.path !== 'string' || c.path === '') return `${at} needs a non-empty path`;
      if (c.lines !== undefined && !pairs(c.lines)) return `${at}: lines must be a list of [from, to] number pairs`;
      if (c.seconds !== undefined && !pairs(c.seconds)) return `${at}: seconds must be a list of [from, to] number pairs`;
      if (c.region !== undefined && !(Array.isArray(c.region) && c.region.length === 4 && c.region.every((x) => typeof x === 'number'))) {
        return `${at}: region must be four numbers`;
      }
      if (c.note !== undefined && typeof c.note !== 'string') return `${at}: note must be a string`;
    }
  }
  return undefined;
}

/** G475: the card's first group cites exactly one file of the writer's artifact dir, whole. Checked lexically here; the
 *  validator then resolves it by realpath (a link out of the dir fails there) and requires a regular file. */
function firstGroupError(g: CitationGroup, artifactDir: string): string | undefined {
  const c = g.citations[0]!;
  const whole = c.lines === undefined && c.seconds === undefined && c.region === undefined;
  if (g.citations.length !== 1 || !whole || !isAbsolute(c.path) || !normalize(c.path).startsWith(`${artifactDir}/`)) {
    return 'its first group must cite exactly one file in your artifact dir, whole, with no lines (the card\'s text, such as card-<n>.md), by absolute path';
  }
  return undefined;
}

function check(value: unknown, validate: GroupsValidate, o: { artifactDir: string; maxCards: number }): CardsCheck {
  if (!Array.isArray(value)) {
    return { ok: false, reason: value === undefined ? 'the card list is missing or unreadable' : 'the card list is not a JSON list' };
  }
  if (value.length === 0) return { ok: false, reason: 'the card list is empty: write at least one card' };
  if (!(value.length <= o.maxCards)) {   // a missing or NaN cap refuses (deny by default)
    return { ok: false, reason: `the card list has ${value.length} cards, over the cap of ${o.maxCards}: the spec needs splitting; escalate rather than write more cards` };
  }
  const items: CardItem[] = [];
  for (let i = 0; i < value.length; i++) {
    const raw: unknown = value[i];
    const fail = (why: string): CardsCheck => ({ ok: false, reason: `item ${i}: ${why}` });
    if (!isObj(raw) || !Object.hasOwn(raw, 'input')) return fail('must be an object with an input');
    const k = unknownKey(raw, ITEM_KEYS);
    if (k !== undefined) return fail(`has an unknown key "${short(k)}" (an item holds input and deps)`);
    let deps: number[] | undefined;
    if (raw.deps !== undefined) {
      const d = raw.deps;
      if (!Array.isArray(d) || !d.every((x) => Number.isInteger(x) && (x as number) >= 0 && (x as number) < i)) {
        return fail('deps must be a list of indices of earlier items (0-based)');
      }
      deps = [...new Set(d as number[])];
    }
    const shape = shapeError(raw.input);
    if (shape !== undefined) return fail(shape);
    const input = raw.input as CitationGroup[];
    const first = firstGroupError(input[0]!, o.artifactDir);
    if (first !== undefined) return fail(first);
    const v = validate(input);
    if (!v.ok) return fail(v.reason);
    items.push(deps === undefined ? { input } : { input, deps });
  }
  return { ok: true, items };
}

/**
 * The parsed cards.json (undefined when absent) checked as a card list: parseSpawnItems' shape, the mod's citation
 * schema exactly, the validator per item, G475's first group, at most o.maxCards items. The first failure is named
 * (`item <i>`). Never throws; the reason is at most REASON_MAX characters. o.artifactDir is the writer's artifact
 * dir, the one `validate` is bound to.
 */
export function checkCards(value: unknown, validate: GroupsValidate, o: { artifactDir: string; maxCards: number }): CardsCheck {
  let r: CardsCheck;
  try {
    r = check(value, validate, o);
  } catch {
    r = { ok: false, reason: 'the card list could not be read as a list of { input, deps? } items' };
  }
  return r.ok ? r : { ok: false, reason: cut(r.reason) };
}
