// Sub-item 3c: the cards[] validator (STEP-3-PLAN §2 3c, §3 3c; DESIGN §4 Templates "Nodes declare named artifacts",
// §6 Prose and guards; G471, G475, G508). The rules are pinned in test/templates/cards.test.ts's header (C1–C8); the
// gate runs it at a card writer's done handoff (policy/gate.ts, rule gate.out-artifact). 3h adds checkDelta here
// (test/templates/delta-emit.test.ts CD1–CD3): delta.json's cards under the same rules.

import { isAbsolute, normalize } from 'node:path';
import type { CitationGroup } from '../domain.ts';
import type { CardDelta } from './engine.ts';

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

const DELTA_KEYS = ['kept', 'revised', 'cancelled', 'added'];
const REVISED_KEYS = new Set(['root', 'card']);
const ADDED_KEYS = new Set(['card', 'deps', 'after']);
const isRoot = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) > 0;

/** A revised or added card: the mod's citation schema, G475's first group, then the validator. */
function cardError(card: unknown, validate: GroupsValidate, artifactDir: string): string | undefined {
  const shape = shapeError(card);
  if (shape !== undefined) return shape.replace('its input', 'its card');
  const groups = card as CitationGroup[];
  const first = firstGroupError(groups[0]!, artifactDir);
  if (first !== undefined) return first;
  const v = validate(groups);
  return v.ok ? undefined : v.reason;
}

function deltaError(value: unknown, validate: GroupsValidate, o: { artifactDir: string; maxCards: number }): string | undefined {
  if (value === undefined) return 'the delta is missing or unreadable';
  if (!isObj(value)) return 'the delta is not a JSON object { kept, revised, cancelled, added }';
  for (const k of DELTA_KEYS) if (!Array.isArray(value[k])) return `the delta needs a list ${k} (empty when nothing is ${k})`;
  const extra = unknownKey(value, new Set(DELTA_KEYS));
  if (extra !== undefined) return `the delta has an unknown key "${short(extra)}" (it holds kept, revised, cancelled, added)`;
  const kept = value.kept as unknown[];
  const revised = value.revised as unknown[];
  const cancelled = value.cancelled as unknown[];
  const added = value.added as unknown[];
  const named = new Set<number>();
  const name = (root: unknown, what: string): string | undefined => {
    if (!isRoot(root)) return `${what}: a card is named by its pipeline root, a positive integer`;
    if (named.has(root)) return `${what}: card ${root} is named twice across kept, revised and cancelled`;
    named.add(root);
    return undefined;
  };
  for (const r of kept) { const why = name(r, 'kept'); if (why) return why; }
  for (const [i, raw] of revised.entries()) {
    const at = `revised ${i}`;
    if (!isObj(raw) || !Object.hasOwn(raw, 'root') || !Object.hasOwn(raw, 'card')) return `${at}: must be an object { root, card }`;
    const k = unknownKey(raw, REVISED_KEYS);
    if (k !== undefined) return `${at}: has an unknown key "${short(k)}" (it holds root and card)`;
    const why = name(raw.root, at) ?? cardError(raw.card, validate, o.artifactDir);
    if (why !== undefined) return why.startsWith(at) ? why : `${at}: ${why}`;
  }
  for (const r of cancelled) { const why = name(r, 'cancelled'); if (why) return why; }
  for (const [i, raw] of added.entries()) {
    const at = `added ${i}`;
    if (!isObj(raw) || !Object.hasOwn(raw, 'card')) return `${at}: must be an object { card, deps?, after? }`;
    const k = unknownKey(raw, ADDED_KEYS);
    if (k !== undefined) return `${at}: has an unknown key "${short(k)}" (it holds card, deps and after)`;
    if (raw.deps !== undefined && !(Array.isArray(raw.deps) && raw.deps.every(isRoot))) return `${at}: deps must be a list of existing card roots`;
    const gone = (raw.deps as number[] | undefined)?.find((d) => cancelled.includes(d));
    if (gone !== undefined) return `${at}: depends on card ${gone}, which this delta cancels`;
    if (raw.after !== undefined && !(Array.isArray(raw.after) && raw.after.every((j) => Number.isInteger(j) && (j as number) >= 0 && (j as number) < i))) {
      return `${at}: after must be a list of indices of earlier added cards (0-based)`;
    }
    const why = cardError(raw.card, validate, o.artifactDir);
    if (why !== undefined) return `${at}: ${why}`;
  }
  const n = revised.length + added.length;
  if (!(n <= o.maxCards)) {   // G592; a missing or NaN cap refuses
    return `the delta revises and adds ${n} cards, over the cap of ${o.maxCards}: the spec needs splitting; escalate rather than write more cards`;
  }
  return undefined;
}

/**
 * 3h: the parsed delta.json (undefined when absent) checked as a CardDelta: exactly { kept, revised, cancelled, added },
 * roots positive integers named once across kept, revised and cancelled (G591), each revised and added card under
 * checkCards' rules (the mod's schema, G475's first group in o.artifactDir, the validator), added deps existing roots
 * the delta does not cancel, `after` earlier added indices, at most o.maxCards revised plus added (G592). Never throws.
 */
export function checkDelta(value: unknown, validate: GroupsValidate, o: { artifactDir: string; maxCards: number }):
  { ok: true; delta: CardDelta } | { ok: false; reason: string } {
  let why: string | undefined;
  try {
    why = deltaError(value, validate, o);
  } catch {
    why = 'the delta could not be read as { kept, revised, cancelled, added }';
  }
  return why === undefined ? { ok: true, delta: value as CardDelta } : { ok: false, reason: cut(why) };
}

export interface Defect { description: string; citations: CitationGroup[] }
const DEFECT_KEYS = new Set(['description', 'citations']);
/** The longest defect description: it is listed in the merge report (check-report.ts). */
export const DEFECT_DESCRIPTION_MAX = 300;

function defectsError(value: unknown, validate: GroupsValidate): string | undefined {
  if (!Array.isArray(value)) return value === undefined ? 'the defect list is missing or unreadable' : 'the defect list is not a JSON list ([] when none is kept)';
  for (const [i, raw] of value.entries()) {
    if (!isObj(raw)) return `defect ${i}: must be an object { description, citations }`;
    const k = unknownKey(raw, DEFECT_KEYS);
    if (k !== undefined) return `defect ${i}: has an unknown key "${short(k)}" (a defect holds description and citations)`;
    if (typeof raw.description !== 'string' || raw.description.trim() === '') return `defect ${i}: needs a non-empty description`;
    if (raw.description.length > DEFECT_DESCRIPTION_MAX) return `defect ${i}: its description is over ${DEFECT_DESCRIPTION_MAX} characters`;
    const shape = shapeError(raw.citations);
    if (shape !== undefined) return `defect ${i}: ${shape.replace('its input', 'its citations')}`;
    const v = validate(raw.citations as CitationGroup[]);
    if (!v.ok) return `defect ${i}: ${v.reason}`;
  }
  return undefined;
}

/**
 * G81 (owner, 2026-11-15): triage's defects.json (undefined when absent) checked as a list of kept defects, [] when none
 * is kept: each { description (non-empty, at most DEFECT_DESCRIPTION_MAX), citations (the mod's citation schema, as a
 * card's input, then the validator) }. Never throws; the reason is at most REASON_MAX characters.
 */
export function checkDefects(value: unknown, validate: GroupsValidate): { ok: true; defects: Defect[] } | { ok: false; reason: string } {
  let why: string | undefined;
  try {
    why = defectsError(value, validate);
  } catch {
    why = 'the defect list could not be read as a list of { description, citations }';
  }
  return why === undefined ? { ok: true, defects: value as Defect[] } : { ok: false, reason: cut(why) };
}
