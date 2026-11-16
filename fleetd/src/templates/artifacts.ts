// Artifact resolution (STEP-1-PLAN.md §2.4 "Traversal"; DESIGN §4 Templates "Nodes declare
// named artifacts"): which task holds a named artifact, and a list artifact's items.

import type { TemplateDef } from '../config/types.ts';
import type { TaskId } from '../domain.ts';
import type { PipelineRow } from '../store/pipelines.ts';
import type { Store } from '../store/store.ts';
import type { TaskRow } from '../store/tasks.ts';
import type { SpawnItem } from './ports.ts';
import { cardSpawn } from './walk.ts';

/**
 * 3h (G593): when the spec at `root` is in a revision round awaiting its cards (notes.revision.phase 'cards') and its
 * card spawn has already made cards, the list its spawn is over and the spec's card pipelines (never a QA pipeline);
 * undefined otherwise (a first decompose writes cards.json).
 */
export function revisionCards(store: Store, root: TaskId): { over: string; cards: PipelineRow[]; qa?: TaskId[] } | undefined {
  const notes = store.tasks.get(root)?.notes as { revision?: { phase?: unknown; qa?: unknown } } | null | undefined;
  if (typeof notes !== 'object' || notes === null || notes.revision?.phase !== 'cards') return undefined;
  const def = store.pipelines.get(root)?.template_def as TemplateDef | undefined;
  const spawn = def === undefined ? undefined : cardSpawn(def);
  if (spawn?.spawn === undefined) return undefined;
  const cards = store.tasks.byRoot(root).filter((t) => t.node === spawn.id).flatMap((t) => store.pipelines.byParentTask(t.id));
  // G81: a QA defect round (routing.ts planJoinRelease) names the QA pipelines whose kept defects it decomposes.
  const qa = Array.isArray(notes.revision.qa) ? { qa: notes.revision.qa as TaskId[] } : {};
  return cards.length > 0 ? { over: spawn.spawn.over, cards, ...qa } : undefined;
}

/**
 * G81 (owner, 2026-11-15): triage's kept defects are a list output, defects.json ([] when none is kept), checked at the
 * gate by cards.ts checkDefects; a non-empty one re-enters the spec (routing.ts hasDefects).
 */
export const DEFECTS = 'defects[]';

/** One kept defect of a QA defect round under fleetd's label (D1..Dn), as the revision record keeps it. */
export interface KeptDefect { label: string; qa: TaskId; description: string }

/**
 * Fleetd's labels for a QA defect round's kept defects (owner, 2026-11-15): D1..Dn in the order of the round's `qa` roots,
 * then each root's defects.json list order, read from `list(root)` (the latest done holder, as routing.ts hasDefects and
 * first-turn.ts qaDefects read it). routing.ts planJoinRelease keeps the result on the revision record, so every reader
 * (gate, socket, first turn, reports) shows the same labels.
 */
export function labelDefects(qa: readonly TaskId[], list: (root: TaskId) => unknown): KeptDefect[] {
  const out: KeptDefect[] = [];
  for (const root of qa) {
    const items = list(root);
    for (const d of Array.isArray(items) ? items : []) {
      const text = (d as { description?: unknown } | null)?.description;
      out.push({ label: `D${out.length + 1}`, qa: root, description: typeof text === 'string' ? text : '' });
    }
  }
  return out;
}

/** The latest (highest seq) `done` node task of the pipeline whose out_artifacts declare `name`. */
export function latestDoneDeclaring(store: Store, root: TaskId, name: string): TaskRow | undefined {
  let found: TaskRow | undefined;
  for (const t of store.tasks.byRoot(root)) {
    if (t.id !== root && t.state === 'done' && t.out_artifacts.includes(name)) found = t;
  }
  return found;
}

/**
 * For each name in the task's in_artifacts, the task holding it: the pipeline root for the
 * template's `input`, else the latest done instance declaring it. A name nothing holds yet is
 * left out.
 */
export function resolveInputs(store: Store, task: TaskRow, def: TemplateDef): Record<string, TaskId> {
  const out: Record<string, TaskId> = {};
  for (const name of task.in_artifacts) {
    if (name === def.input) {
      out[name] = task.root;
      continue;
    }
    const holder = latestDoneDeclaring(store, task.root, name);
    if (holder) out[name] = holder.id;
  }
  return out;
}

/** A list artifact's value as spawn items, or a reason it is not one. */
export function parseSpawnItems(value: unknown): SpawnItem[] | { error: string } {
  if (!Array.isArray(value)) return { error: value === undefined ? 'the list artifact is missing' : 'the list artifact is not a list' };
  const items: SpawnItem[] = [];
  for (const [i, raw] of value.entries()) {
    if (typeof raw !== 'object' || raw === null || !Object.hasOwn(raw, 'input')) {
      return { error: `item ${i} is not an object with an input` };
    }
    const r = raw as { input: unknown; deps?: unknown };
    if (r.deps !== undefined) {
      if (!Array.isArray(r.deps) || !r.deps.every((d) => Number.isInteger(d) && d >= 0 && d < i)) {
        return { error: `item ${i}'s deps must be indices of earlier items` };
      }
      items.push({ input: r.input, deps: [...new Set(r.deps as number[])] });
    } else {
      items.push({ input: r.input });
    }
  }
  return items;
}
