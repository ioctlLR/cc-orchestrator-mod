// 4c's deciders: the plain paths as pure functions returning a Plan (STEP-1-PLAN.md §2.4,
// §3 4c; the rules are pinned in the header of test/templates/engine.test.ts). A completion
// walks on, a send-back on a node with no `rounds` appends its target, user and external checks,
// spawn and join. 4d's routing.ts routes every event first and falls back to these for the plain
// paths; what they do not route (outcomes other than done, review changes, red scripts, rounds,
// gates) still throws NotRoutedYet, so a caller that skips routing.ts fails loudly.

import type { NodeDef, TemplateDef } from '../config/types.ts';
import type { PipelineRow } from '../store/pipelines.ts';
import type { TaskRow } from '../store/tasks.ts';
import type { EngineEvent } from './engine.ts';
import { fleetdRung, notesText } from './ladder.ts';
import { NotRoutedYet, type Op, type Plan } from './plan.ts';
import type { SpawnItem } from './ports.ts';
import { isLiveWorker } from './walk.ts';

/** What a decider sees of one node task. `node` is absent for a task with no template node (4d's
 *  ladder nodes, `@escalation` / `@question`, G19). */
export interface NodeCtx { task: TaskRow; node?: NodeDef; def: TemplateDef; pipeline: PipelineRow }
/** A NodeCtx whose task is a template node. */
export type TemplateNodeCtx = NodeCtx & { node: NodeDef };

/** The template node, or NotRoutedYet for a ladder node (4d's). */
function withNode(c: NodeCtx): TemplateNodeCtx {
  if (c.node === undefined) throw new NotRoutedYet(`task ${c.task.id} (${c.task.node}), not a template node`);
  return c as TemplateNodeCtx;
}

/** The engine-side facts an entry needs (queries the engine makes before deciding). */
export type EntryFacts =
  | { kind: 'user'; preApproved: string | null; notice?: string }   // an approval accepted at entry, and why; notice: D-P7's drafted-spec summary
  | { kind: 'external' }
  | { kind: 'spawn'; items: SpawnItem[] | { error: string }; templateKnown: boolean }
  | { kind: 'join' };

type NodeEvent = Extract<EngineEvent, { kind: 'handoff' | 'verdict' | 'script' | 'user-check' | 'external' }>;

const complete = (c: NodeCtx, reason?: string): Op[] =>
  [{ op: 'state', task: c.task.id, to: 'done', reason }, { op: 'advance', from: c.task.id }];

function sendBack(c: NodeCtx, target: string, reason: string): Op[] {
  return [{ op: 'state', task: c.task.id, to: 'done', reason }, { op: 'append', after: c.task.id, node: target }];
}

function requireState(c: NodeCtx, state: TaskRow['state'], what: string): void {
  if (c.task.state !== state) throw new Error(`${what} for task ${c.task.id} (${c.task.node}), which is ${c.task.state}, not ${state}`);
}

/** A worker-performed event (handoff, verdict, script) or a user/external check's answer. */
export function planEvent(ctx: NodeCtx, ev: NodeEvent): Plan {
  const c = withNode(ctx);
  const n = c.node;
  switch (ev.kind) {
    case 'handoff': {
      requireState(c, 'running', 'handoff');
      if (c.task.performer?.kind !== 'agent') throw new Error(`handoff for task ${c.task.id}, not performed by an agent type`);
      if (ev.outcome !== 'done') throw new NotRoutedYet(`handoff ${ev.outcome}`);
      if (n.function === 'check') {
        if (ev.review !== 'accept') throw new NotRoutedYet(`review ${ev.review ?? '(missing)'} on check ${n.id}`);
        return complete(c, 'review accept');
      }
      return complete(c);
    }
    case 'verdict': {
      requireState(c, 'running', 'verdict');
      if (c.task.performer?.kind !== 'judge' || n.function !== 'check') {
        throw new NotRoutedYet(`verdict on ${n.id}, not a judge check`);
      }
      if (ev.decision === 'accept') {
        if (n.commit) return complete(c, 'gate accept');   // the gate commit is 4d's
        return complete(c, 'accept');
      }
      if (ev.decision !== 'send-back') throw new NotRoutedYet(`verdict ${ev.decision}`);
      if (n.rounds !== undefined) throw new NotRoutedYet(`send-back counted under rounds.${n.rounds}`);
      const allowed = n.send_back ?? [];
      const target = ev.target ?? (allowed.length === 1 ? allowed[0] : undefined);
      if (target === undefined || !allowed.includes(target)) {
        throw new Error(`send-back from ${n.id} to ${String(ev.target)}: not one of its targets (${allowed.join(', ')})`);
      }
      const notes = notesText(ev.notes);
      return sendBack(c, target, notes ? `send-back: ${notes}` : 'send-back');
    }
    case 'script': {
      requireState(c, 'running', 'script result');
      if (c.task.performer?.kind !== 'script') throw new Error(`script result for task ${c.task.id}, not performed by a script`);
      if (!ev.ok) throw new NotRoutedYet(`script ${n.id} not ok`);
      return complete(c, 'script ok');
    }
    case 'user-check': {
      requireState(c, 'needs-approval', 'user-check');
      if (c.task.performer?.kind !== 'user') throw new Error(`user-check for task ${c.task.id}, not a user check`);
      if (ev.decision === 'dismiss-defects') throw new Error(`dismiss-defects on ${n.id}: only an escalation rung dismisses a QA round's kept defects (G81)`);
      const by = `by ${ev.by}`;
      if (ev.decision === 'accept') {
        return [{ op: 'state', task: c.task.id, to: 'running', reason: `accepted ${by}` }, ...complete(c, `accepted ${by}`)];
      }
      const target = n.send_back?.[0];
      if (target === undefined) throw new Error(`user check ${n.id} names no send_back target`);
      const why = ev.notes ? `sent back ${by}: ${ev.notes}` : `sent back ${by}`;
      return [{ op: 'state', task: c.task.id, to: 'running', reason: why }, ...sendBack(c, target, why)];
    }
    case 'external': {
      requireState(c, 'running', 'external result');
      if (c.task.performer?.kind !== 'external') throw new Error(`external result for task ${c.task.id}, not an external check`);
      const name = c.task.performer.name;
      if (ev.status === 'success') return complete(c, `external ${name} succeeded`);
      const target = n.send_back?.[0];
      if (target !== undefined) return sendBack(c, target, `external ${name} failed`);
      // G22 (ruled 2026-10-20): no send_back → escalates at fleetd; no successor.
      const trigger = { kind: 'external-failure', check: n.id, external: name };
      return [{ op: 'escalate', task: c.task.id, trigger, reason: `external ${name} failed`, rung: fleetdRung(trigger) }];
    }
  }
}

/** An engine-run node newly ready: ready → assigned → running, then what its kind does at entry. */
export function planEntry(ctx: NodeCtx, f: EntryFacts): Plan {
  const c = withNode(ctx);
  const id = c.task.id;
  const ops: Op[] = [
    { op: 'state', task: id, to: 'assigned', reason: 'entered by fleetd' },
    { op: 'state', task: id, to: 'running', reason: 'entered by fleetd' },
  ];
  switch (f.kind) {
    case 'user': {
      if (f.preApproved !== null && c.node.approval === 'spec') return [...ops, ...specGoesOn(c, f.preApproved, f.notice), ...complete(c, f.preApproved)];
      if (f.preApproved !== null) return [...ops, ...complete(c, f.preApproved)];
      const merge = c.node.approval === 'merge';
      ops.push({ op: 'state', task: id, to: 'needs-approval', reason: 'waiting on the user' });
      ops.push({ op: 'write-report', task: id });
      ops.push({ op: 'raise-issue', issue: {
        account: c.pipeline.account, root: c.pipeline.root, kind: merge ? 'merge-approval' : 'approval',
        title: merge ? `Merge approval: ${c.def.name}` : `Approval: ${c.def.name} ${c.node.id}`,
        text: `Pipeline ${c.pipeline.root} (${c.def.name}) waits on ${c.node.id} (task ${id}): accept or send back.`,
      } });
      return ops;
    }
    case 'external':
      return [...ops, { op: 'poll-external', task: id }];
    case 'spawn': {
      const spec = c.node.spawn;
      if (!spec) throw new Error(`spawn node ${c.node.id} has no spawn`);
      if (!f.templateKnown || 'error' in f.items) {
        const bad = 'error' in f.items ? `${spec.over}: ${f.items.error}` : `template ${spec.template} is not loaded`;
        const trigger = { kind: 'spawn-input', over: spec.over, reason: bad };
        return [...ops, { op: 'escalate', task: id, trigger, reason: `spawn ${c.node.id}: ${bad}`, rung: fleetdRung(trigger) }];
      }
      if (f.items.length === 0) {   // G34 (a): a spawn over an empty list escalates instead of releasing its join
        const trigger = { kind: 'spawn-empty', over: spec.over };
        return [...ops, { op: 'escalate', task: id, trigger, reason: `spawn ${c.node.id}: ${spec.over} is empty`, rung: fleetdRung(trigger) }];
      }
      return [...ops, { op: 'spawn', task: id, template: spec.template, items: f.items },
        ...complete(c, `spawned ${f.items.length}`)];
    }
    case 'join':
      return ops;   // released by planJoin when its spawn instance's children are all closed
  }
}

/**
 * D-P7 (owner, 2026-11-15): a spec approval accepted at entry is recorded on the root (`spec_approvals`), and in notice
 * mode its person gets a notice with the drafted spec's summary, which parks nothing but lets them cancel the pipeline.
 */
function specGoesOn(c: TemplateNodeCtx, why: string, notice: string | undefined): Op[] {
  const root = c.pipeline.root;
  const ops: Op[] = [{ op: 'append-note', task: root, key: SPEC_APPROVALS, value: { check: c.task.id, decision: notice !== undefined ? 'notice' : 'not-asked', reason: why } }];
  if (notice === undefined) return ops;
  return [...ops, { op: 'raise-issue', issue: {
    account: c.pipeline.account, root, kind: 'spec-drafted', title: `Spec drafted: ${c.def.name} pipeline ${root}`,
    text: `The spec for ${c.def.name} pipeline ${root} is drafted from your requirements and goes on to cards without waiting for you. `
      + `If it misreads them, stop it: Cancel pipeline. The spec writer's summary:\n${notice}`,
  } }];
}

/** Where the person's spec approval decisions are kept on the spec root's notes (D-P7's trial record). */
export const SPEC_APPROVALS = 'spec_approvals';

/** A running join whose own spawn instance's children are all closed or cancelled. */
export function planJoin(c: NodeCtx): Plan {
  return complete(withNode(c), 'every child closed');
}

/**
 * Cancel of an open pipeline root: every non-terminal task of it and its children, recursively;
 * a live worker is stopped and its attempt row ended cancelled (G34 c), a parked user check is not.
 */
export function planCancel(pipelines: { pipeline: PipelineRow; open: TaskRow[] }[]): Plan {
  const ops: Op[] = [];
  for (const { pipeline, open } of pipelines) {
    for (const t of open) {
      if (t.id === pipeline.root) continue;
      ops.push({ op: 'state', task: t.id, to: 'cancelled', reason: `pipeline ${pipeline.root} cancelled` });
      if (isLiveWorker(t)) {
        ops.push({ op: 'end-attempt', task: t.id, end: { state: 'cancelled', ended_by: 'cancel' } }, { op: 'stop', task: t.id, why: 'cancel' });
      }
    }
    if (pipeline.state === 'open') ops.push({ op: 'close', root: pipeline.root, as: 'cancelled' });
  }
  return ops;
}
