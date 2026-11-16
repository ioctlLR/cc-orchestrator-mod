// role: fleetd's role lines for a task's first turn, Anthropic or local (owner, 2026-11-09: the same task gets the
// same first turn on either backend; only the result tools' names differ, and a check whose type lists no fleet_verdict
// ends with fleet_handoff's review) (STEP-3-PLAN §3 3f, §2 3f; G477; DESIGN §4 Outcomes
// and gates, Escalation, §10). The rules are pinned in the header of test/exchange/role.test.ts (RL1–RL4).
// Built only from config (the node, the type) and fleetd's own fields (ids, the rung): never from text a worker
// wrote, so these lines sit outside the data fences.

import type { AgentType, NodeDef } from '../config/types.ts';
import type { Rung } from '../domain.ts';
import { DEFECTS } from '../templates/artifacts.ts';
import { QUESTION_NODE } from '../templates/ladder.ts';
import { offeredFleetTools } from '../policy/classify.ts';
import type { TaskRow } from '../store/tasks.ts';

/** A declared list output (`cards[]`) travels as `<name>.json` in the artifact dir (G475); in a revision round, the one
 *  named by `delta` as delta.json (3h). */
function outputLine(out: string, handoff: string, delta?: string, qa?: boolean): string {
  if (out === delta && qa === true) {
    return `Output "${out.slice(0, -2)}": this is a QA defect round, so a delta over the existing cards that adds new cards for the kept defects not marked dismissed (every existing card is integrated, so kept; a dismissed defect needs no card), written as delta.json in your artifact dir and cited whole by your ${handoff}.`;
  }
  if (out === delta) {
    return `Output "${out.slice(0, -2)}": this is a revision round, so a delta over the existing cards (kept, revised, cancelled, added), written as delta.json in your artifact dir and cited whole by your ${handoff}.`;
  }
  if (out === DEFECTS) {   // G81 (owner, 2026-11-15)
    return `Output "defects": the kept defects as a list, written as defects.json in your artifact dir ([{ "description": ..., "citations": [citation groups] }], [] when none is kept) and cited whole by your ${handoff}.`;
  }
  return out.endsWith('[]')
    ? `Output "${out.slice(0, -2)}": a list, written as ${out.slice(0, -2)}.json in your artifact dir and cited whole by your ${handoff}.`
    : `Output "${out}": the citation groups of your ${handoff} (a file you write for it goes in your artifact dir, cited whole).`;
}

/** A result tool's name as the type's backend exposes it: the mod's MCP tools for a Claude type, ESA's own for local. */
const toolName = (type: AgentType, name: string): string => (type.model !== undefined ? `mcp__fleet__${name}` : name);

export function roleLines(i: { task: TaskRow; node?: NodeDef; type: AgentType; rung?: Rung; delta?: string; qa?: boolean; qaRound?: boolean; qaLabels?: string[]; sendBackTo?: string; specChange?: boolean }): string[] {
  const { task, node, type, rung } = i;
  const t = (name: string): string => toolName(type, name);
  // D-P19(2): a check ends with fleet_verdict when its performer is offered it (a judge's check), else with a handoff's
  // review (a reviewer): the same rule the launch and the gate apply (classify.ts roleRefusal).
  const verdict = offeredFleetTools(type, task).includes('fleet_verdict');
  const who = `(agent type ${type.name}) of pipeline ${task.root}`;
  if (rung !== undefined) {
    if (task.node === QUESTION_NODE) {
      return [`Role: you are the ${rung} rung of the escalation ladder ${who}, answering a worker's question.`,
        `End with ${t('fleet_answer')} to answer it, or ${t('fleet_escalate')} to pass it up the ladder.`];
    }
    return [`Role: you are the ${rung} rung of the escalation ladder ${who}, deciding an escalation.`,
      `End with ${t('fleet_verdict')}: accept, send-back ${i.sendBackTo !== undefined ? `(target ${i.sendBackTo})` : '(with the target node)'} or escalate to the next rung.`,
      ...(rung === 'judge' ? ['With escalate, set user_only to skip Fable and go straight to the person.'] : []),
      // G81 (owner, 2026-11-15): an escalation from an open QA defect round may end it without new cards.
      ...(i.qaRound === true ? [rung === 'fable'
        ? `This escalation comes from a QA defect round: you may also end with dismiss-defects, notes the reason, when kept defects need no card (a false positive, already fixed, or out of scope). Name them in defects by fleetd's label${i.qaLabels !== undefined && i.qaLabels.length > 0 ? ` (not yet dismissed: ${i.qaLabels.join(', ')})` : ''}, e.g. ["D2"]: while others remain, the escalated task is retried with those marked dismissed; with every one dismissed (or defects left out) the spec goes to merge approval. Your reason goes in the merge report.`
        : 'This escalation comes from a QA defect round: only Fable or the person may dismiss its kept defects; to have them dismissed, escalate with notes saying why.'] : [])];
  }
  if (node?.function === 'check') {
    const targets = node.send_back ?? [];
    // A check whose type has no fleet_verdict: its fleet_handoff carries review accept or changes (DESIGN §10).
    if (!verdict) return [`Role: you are the check ${node.id} ${who}.`, `End with ${t('fleet_handoff')}, its review set to accept or changes.`];
    return [`Role: you are the check ${node.id} ${who}.`,
      `End with ${t('fleet_verdict')}: accept, send-back${targets.length > 0 ? ` (target one of: ${targets.join(', ')})` : ' (no target allowed here)'} or escalate.`,
      // D-P7 (owner, 2026-11-15): a spec change is the reviser's word; this check confirms it.
      ...(i.specChange === true ? ['This round comes from a spec change: the reviser says the person\'s requirements and done criteria still hold. Before accepting, confirm the revised spec still meets every one of them. If one would have to change, end with spec-revision, notes { "kind": "reqs-change", "text": ... } naming it: the person then re-approves.'] : [])];
  }
  if (node !== undefined) {
    return [`Role: you are the ${node.function} node ${node.id} ${who}.`, ...(node.out ?? []).map((o) => outputLine(o, t('fleet_handoff'), i.delta, i.qa)), `End with ${t('fleet_handoff')}.`];
  }
  return [`Role: you are node ${task.node} ${who}.`, task.fn === 'check' ? (!verdict ? `End with ${t('fleet_handoff')}, its review set to accept or changes.` : `End with ${t('fleet_verdict')}.`) : `End with ${t('fleet_handoff')}.`];
}
