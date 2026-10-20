// Pure traversal over a TemplateDef (STEP-1-PLAN.md §2.4 "Traversal", G4): node lookup, the
// forward successor, and a `by` string's performer.

import type { NodeDef, TemplateDef } from '../config/types.ts';
import type { Performer, TaskState } from '../domain.ts';
import type { TaskRow } from '../store/tasks.ts';

export function nodeDef(def: TemplateDef, id: string): NodeDef {
  const n = def.nodes.find((x) => x.id === id);
  if (!n) throw new Error(`template ${def.name} has no node ${id}`);
  return n;
}

/**
 * The node that follows a completed instance of `id`: for a revise node its `returns_to`;
 * otherwise the next node in list order that is not a revise node (revise nodes are entered
 * only by a send-back). undefined past the last node: the pipeline closes.
 */
export function successor(def: TemplateDef, id: string): NodeDef | undefined {
  const i = def.nodes.findIndex((x) => x.id === id);
  if (i < 0) throw new Error(`template ${def.name} has no node ${id}`);
  const n = def.nodes[i] as NodeDef;
  if (n.function === 'revise') {
    if (n.returns_to === undefined) throw new Error(`revise node ${id} of ${def.name} has no returns_to`);
    return nodeDef(def, n.returns_to);
  }
  return def.nodes.slice(i + 1).find((x) => x.function !== 'revise');
}

/** The template's card spawn: its first spawn node (spawn-cards over decompose's `cards[]`). */
export function cardSpawn(def: TemplateDef): NodeDef | undefined {
  return def.nodes.find((n) => n.function === 'spawn');
}

/** A node's performer from its `by`; spawn and join nodes have none. */
export function performerOf(n: NodeDef): Performer | null {
  if (n.function === 'spawn' || n.function === 'join' || n.by === undefined) return null;
  const by = n.by;
  if (by === 'judge') return { kind: 'judge' };
  if (by === 'user') return { kind: 'user' };
  if (by.startsWith('script:')) return { kind: 'script', name: by.slice('script:'.length) };
  if (by.startsWith('external:')) return { kind: 'external', name: by.slice('external:'.length) };
  return { kind: 'agent', type: by };
}

/** Entered by the engine itself (no claim, no attempt): user and external checks, spawn and join. */
export function isEngineRun(t: Pick<TaskRow, 'fn' | 'performer'>): boolean {
  return t.fn === 'spawn' || t.fn === 'join' || t.performer?.kind === 'user' || t.performer?.kind === 'external';
}

/** Performed by a worker the scheduler runs: an agent type, a judge or a script. */
export function isWorker(t: Pick<TaskRow, 'performer'>): boolean {
  const k = t.performer?.kind;
  return k === 'agent' || k === 'judge' || k === 'script';
}

/** States in which a worker's session may be alive: claimed, running, or parked (asking, or on a held call). */
export const LIVE_STATES: ReadonlySet<TaskState> = new Set<TaskState>(['assigned', 'running', 'needs-input', 'needs-approval']);

/** A worker task whose session may be alive: cancelling it stops it and ends its attempt row (G34 c). */
export function isLiveWorker(t: Pick<TaskRow, 'performer' | 'state'>): boolean {
  return LIVE_STATES.has(t.state) && isWorker(t);
}
