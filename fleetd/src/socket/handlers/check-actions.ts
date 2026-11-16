// What a person may decide on a pending user check (owner, 2026-11-15: the inbox's buttons match what fleetd accepts).
// One decider: issue.ts pendingOf lists the actions, and approve.ts and deny.ts refuse the rest up front (409 with the
// reason), so nothing a person can press becomes a hidden 500. The rules are the engine's:
// - A template check (plain.ts): accept; send-back only when the node names a send_back target.
// - An escalation at the user rung (ladder.ts): accept retries the escalated task (ladder.ts acceptRefusal), with one
//   more round when a round limit raised it; no send-back (not routed at a rung); dismiss-defects while delta.ts
//   dismissRefusal allows it, with the round's kept defects by label (only all of them when accept is not routable).
// - A question at the user rung: none (the person answers the question itself).

import type { Rung, TaskId } from '../../domain.ts';
import type { Store } from '../../store/store.ts';
import type { TaskRow } from '../../store/tasks.ts';
import { dismissRefusal } from '../../templates/delta.ts';
import { ESCALATION_NODE, QUESTION_NODE, acceptRefusal, partialDismissRefusal } from '../../templates/ladder.ts';
import type { RevisionRecord } from '../../templates/routing.ts';

export type CheckDecision = 'accept' | 'send-back' | 'dismiss-defects';

export interface DefectChoice { label: string; description: string; dismissed?: { by: string; reason: string } }

export type CheckAction =
  | { decision: 'accept' | 'send-back'; label: string }
  | { decision: 'dismiss-defects'; label: string; defects: DefectChoice[] };

export interface CheckOptions {
  actions: CheckAction[];
  /** Why each decision not offered would be refused. */
  refused: Partial<Record<CheckDecision, string>>;
  /** For an escalation: its rung and the spec's revision record (deny.ts checks a dismissal's reason and labels). */
  escalation?: { rung: Rung; revision: RevisionRecord | undefined; partial: string | null };
}

const NO_DISMISS = 'only an escalation at your rung from a QA defect round dismisses kept defects';

export function checkOptions(store: Store, task: TaskRow): CheckOptions {
  if (task.node === QUESTION_NODE) {
    const why = 'this is a question: answer it, rather than accept or send it back';
    return { actions: [], refused: { accept: why, 'send-back': why, 'dismiss-defects': why } };
  }
  if (task.node === ESCALATION_NODE) return escalationOptions(store, task);
  const def = store.pipelines.get(task.root)?.template_def as { nodes?: { id?: unknown; send_back?: unknown }[] } | undefined;
  const target = (def?.nodes ?? []).find((n) => n.id === task.node)?.send_back;
  const first = Array.isArray(target) && typeof target[0] === 'string' ? target[0] : undefined;
  const actions: CheckAction[] = [{ decision: 'accept', label: 'Accept' }];
  if (first !== undefined) actions.push({ decision: 'send-back', label: `Send back to ${first}` });
  return { actions, refused: {
    ...(first === undefined ? { 'send-back': `${task.node} has no send-back target: accept it, or cancel the pipeline` } : {}),
    'dismiss-defects': NO_DISMISS,
  } };
}

function escalationOptions(store: Store, task: TaskRow): CheckOptions {
  const link = task.trigger as { escalation?: unknown } | null;
  const esc = typeof link?.escalation === 'number' ? store.escalations.get(link.escalation) : undefined;
  if (esc === undefined || esc.state !== 'open') {
    const why = 'this escalation is no longer open';
    return { actions: [], refused: { accept: why, 'send-back': why, 'dismiss-defects': why } };
  }
  const e = store.tasks.get(esc.task);
  const revision = (store.tasks.get(e?.root ?? esc.task)?.notes as { revision?: RevisionRecord } | null)?.revision;
  const actions: CheckAction[] = [];
  const refused: CheckOptions['refused'] = {
    'send-back': 'a send-back at your rung is not routed: accept (retry), dismiss kept defects where offered, or cancel the pipeline',
  };
  const noAccept = acceptRefusal(esc.trigger, e?.state, esc.task);
  if (noAccept === null) actions.push({ decision: 'accept', label: acceptLabel(esc.trigger, esc.task, e) });
  else refused.accept = noAccept;
  const noPartial = partialDismissRefusal(esc.trigger, e?.state, esc.task);
  const noDismiss = dismissRefusal(revision, esc.rung, 'reason given at submit');
  if (noDismiss === null) {
    // A partial dismissal retries the escalated task, so per-defect choices only where that is routable; else all of them.
    const defects = noPartial !== null ? [] : (revision?.defects ?? []).map((d): DefectChoice => {
      const gone = revision?.dismissed?.find((x) => x.label === d.label);
      return { label: d.label, description: d.description, ...(gone ? { dismissed: { by: gone.by, reason: gone.reason } } : {}) };
    });
    actions.push({ decision: 'dismiss-defects', label: 'Dismiss kept QA defects', defects });
  } else refused['dismiss-defects'] = noDismiss;
  return { actions, refused, escalation: { rung: esc.rung, revision, partial: noPartial } };
}

function acceptLabel(trigger: unknown, id: TaskId, e: TaskRow | undefined): string {
  const t = trigger as { kind?: unknown; round?: unknown; op?: { op?: unknown } } | null;
  if (t?.kind === 'effect') return `Retry the failed step (${String(t.op?.op ?? '?')}) for task ${id}`;
  const rounds = t?.kind === 'rounds' && typeof t.round === 'string' ? `; grants one more ${t.round} round` : '';
  return `Retry task ${id} (node ${e?.node ?? '?'})${rounds}`;
}
