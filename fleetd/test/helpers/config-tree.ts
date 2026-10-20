// writeConfigTree(dir, spec): writes a fleetd config dir (DESIGN §12) from a JS object, so a
// test states its config inline. copyBasic(dir) copies the committed complete tree
// (test/fixtures/config/basic/) so a test can start from it and overlay its own deltas.
//
// Spec → files (every path relative to `dir`; parent dirs are created):
//   accounts:       { owner: {...} }                  → accounts/owner.json
//   agents:         { judge: {...} }                  → agents/judge.json
//   templates:      { linear: {...} }                 → templates/linear.json
//   projects:       { 'local/afward/scratch': {...} } → projects/local/afward/scratch.json
//   merge:          { 'local/afward/scratch': {...} } → projects/local/afward/scratch.merge.json (G18)
//   skills:         { review: '# text' }              → skills/review.md
//   prompts:        { judge: '# text' }               → prompts/judge.md
//   endpoints, loops, policy, esaProfiles             → endpoints.json, loops.json, policy.json, esa-profiles.json
//   files:          { 'router.key': 'k', 'tokens/owner.token': 't' } → any other path, as given
// A string value is written verbatim (so a test can write broken JSON or a non-JSON file under
// a .json name); any other value is JSON (2-space indent, trailing newline). An `undefined`
// value writes nothing. Existing files are overwritten; nothing is deleted.
//
// Also shared by test/config/*.test.ts: LoadDeps (loadConfig's deps), fakeUsers, acceptAllTemplates
// (a stub for 4a's validateTemplates), loadDeps() (the basic tree's owner resolves to OWNER_UID,
// fleetd runs as FLEET_UID, not dev), stringsIn (every string in a snapshot, through Maps) and
// dumpConfig (a stable deep dump).

import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { TemplateDef, UserResolver } from '../../src/config/types.ts';

export const BASIC_CONFIG = join(import.meta.dirname, '..', 'fixtures', 'config', 'basic');

type Body = unknown; // string → verbatim, anything else → JSON

export interface ConfigTreeSpec {
  accounts?: Record<string, Body>;
  agents?: Record<string, Body>;
  templates?: Record<string, Body>;
  projects?: Record<string, Body>;
  merge?: Record<string, Body>;
  skills?: Record<string, string>;
  prompts?: Record<string, string>;
  endpoints?: Body;
  loops?: Body;
  policy?: Body;
  esaProfiles?: Body;
  files?: Record<string, Body>;
}

function render(body: Body): string {
  return typeof body === 'string' ? body : JSON.stringify(body, null, 2) + '\n';
}

function put(dir: string, rel: string, body: Body): void {
  if (body === undefined) return;
  const path = join(dir, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, render(body));
}

function putAll(dir: string, map: Record<string, Body> | undefined, toRel: (name: string) => string): void {
  if (!map) return;
  for (const [name, body] of Object.entries(map)) put(dir, toRel(name), body);
}

/** Write `spec` into `dir` (created if missing). Returns `dir`. */
export function writeConfigTree(dir: string, spec: ConfigTreeSpec): string {
  mkdirSync(dir, { recursive: true });
  putAll(dir, spec.accounts, (n) => `accounts/${n}.json`);
  putAll(dir, spec.agents, (n) => `agents/${n}.json`);
  putAll(dir, spec.templates, (n) => `templates/${n}.json`);
  putAll(dir, spec.projects, (k) => `projects/${k}.json`);
  putAll(dir, spec.merge, (k) => `projects/${k}.merge.json`);
  putAll(dir, spec.skills, (n) => `skills/${n}.md`);
  putAll(dir, spec.prompts, (n) => `prompts/${n}.md`);
  put(dir, 'endpoints.json', spec.endpoints);
  put(dir, 'loops.json', spec.loops);
  put(dir, 'policy.json', spec.policy);
  put(dir, 'esa-profiles.json', spec.esaProfiles);
  putAll(dir, spec.files, (p) => p);
  return dir;
}

/** Copy the complete valid tree into `dir` (created if missing), then apply `overlay`. Returns `dir`. */
export function copyBasic(dir: string, overlay: ConfigTreeSpec = {}): string {
  mkdirSync(dir, { recursive: true });
  cpSync(BASIC_CONFIG, dir, { recursive: true });
  return writeConfigTree(dir, overlay);
}

/** A fixture file of the basic tree, parsed, for a test to modify and write back. */
export function basicJson(rel: string): any {
  return JSON.parse(readFileSync(join(BASIC_CONFIG, rel), 'utf8'));
}

// ---- shared by test/config/*.test.ts ----

/** The deps loadConfig (src/config/load.ts) takes; watchConfig takes these plus a clock. */
export interface LoadDeps {
  users: UserResolver;
  fleetUid: number;
  dev: boolean;
  validateTemplates?: ValidateTemplates;
}

/** 4a's whole-set template validator (src/templates/validate.ts), injected into the loader. */
export type ValidateTemplates = (all: ReadonlyMap<string, TemplateDef>, agentTypes: ReadonlySet<string>) =>
  { accepted: Map<string, TemplateDef>; errors: { name: string; reason: string }[] };

/** A UserResolver over a fixed table; `calls` records every name asked for. */
export function fakeUsers(table: Record<string, number>): UserResolver & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    uidOf(user: string): number | undefined {
      calls.push(user);
      return Object.hasOwn(table, user) ? table[user] : undefined;
    },
  };
}

/** 4a's validator is not wired into 2b's tests: accept every template. */
export const acceptAllTemplates: ValidateTemplates = (all) => ({ accepted: new Map(all), errors: [] });

/** The uid the basic tree's owner (`unix_user: afward`) resolves to, and fleetd's own uid, in tests. */
export const OWNER_UID = 1000;
export const FLEET_UID = 999;

export function loadDeps(over: Partial<LoadDeps> = {}): LoadDeps {
  return { users: fakeUsers({ afward: OWNER_UID }), fleetUid: FLEET_UID, dev: false, validateTemplates: acceptAllTemplates, ...over };
}

/** Every string anywhere in `v`: object keys and values, array items, Map keys and values, Set items. */
export function stringsIn(v: unknown, out: string[] = [], seen = new Set<unknown>()): string[] {
  if (typeof v === 'string') { out.push(v); return out; }
  if (v === null || typeof v !== 'object' || seen.has(v)) return out;
  seen.add(v);
  if (v instanceof Map) for (const [k, x] of v) { stringsIn(k, out, seen); stringsIn(x, out, seen); }
  else if (v instanceof Set) for (const x of v) stringsIn(x, out, seen);
  else if (Array.isArray(v)) for (const x of v) stringsIn(x, out, seen);
  else for (const [k, x] of Object.entries(v)) { out.push(k); stringsIn(x, out, seen); }
  return out;
}

/** A deep, order-stable dump of a snapshot (Maps as sorted entry lists), for "nothing changed" checks. */
export function dumpConfig(cfg: unknown): string {
  return JSON.stringify(cfg, (_k, v: unknown) => {
    if (v instanceof Map) return { __map: [...v.entries()].sort(([a], [b]) => String(a).localeCompare(String(b))) };
    if (v instanceof Set) return { __set: [...v] };
    return v;
  });
}
