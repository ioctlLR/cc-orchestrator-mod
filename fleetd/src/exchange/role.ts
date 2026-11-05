// role: fleetd's role lines for an Anthropic task's first turn (STEP-3-PLAN §3 3f, §2 3f; G477; DESIGN §4 Outcomes
// and gates, Escalation, §10). The rules are pinned in the header of test/exchange/role.test.ts (RL1–RL4).
// Built only from config (the node, the type) and fleetd's own fields (ids, the rung): never from text a worker
// wrote, so these lines sit outside the data fences.

import type { AgentType, NodeDef } from '../config/types.ts';
import type { Rung } from '../domain.ts';
import { QUESTION_NODE } from '../templates/ladder.ts';
import type { TaskRow } from '../store/tasks.ts';

/** A declared list output (`cards[]`) travels as `<name>.json` in the artifact dir (G475); in a revision round, the one
 *  named by `delta` as delta.json (3h). */
function outputLine(out: string, delta?: string): string {
  if (out === delta) {
    return `Output "${out.slice(0, -2)}": this is a revision round, so a delta over the existing cards (kept, revised, cancelled, added), written as delta.json in your artifact dir and cited whole by your mcp__fleet__fleet_handoff.`;
  }
  return out.endsWith('[]')
    ? `Output "${out.slice(0, -2)}": a list, written as ${out.slice(0, -2)}.json in your artifact dir and cited whole by your mcp__fleet__fleet_handoff.`
    : `Output "${out}": the citation groups of your mcp__fleet__fleet_handoff (a file you write for it goes in your artifact dir, cited whole).`;
}

export function roleLines(i: { task: TaskRow; node?: NodeDef; type: AgentType; rung?: Rung; delta?: string; sendBackTo?: string }): string[] {
  const { task, node, type, rung } = i;
  const who = `(agent type ${type.name}) of pipeline ${task.root}`;
  if (rung !== undefined) {
    if (task.node === QUESTION_NODE) {
      return [`Role: you are the ${rung} rung of the escalation ladder ${who}, answering a worker's question.`,
        'End with mcp__fleet__fleet_answer to answer it, or mcp__fleet__fleet_escalate to pass it up the ladder.'];
    }
    return [`Role: you are the ${rung} rung of the escalation ladder ${who}, deciding an escalation.`,
      `End with mcp__fleet__fleet_verdict: accept, send-back ${i.sendBackTo !== undefined ? `(target ${i.sendBackTo})` : '(with the target node)'} or escalate to the next rung.`,
      ...(rung === 'judge' ? ['With escalate, set user_only to skip Fable and go straight to the person.'] : [])];
  }
  if (node?.function === 'check') {
    const targets = node.send_back ?? [];
    return [`Role: you are the check ${node.id} ${who}.`,
      `End with mcp__fleet__fleet_verdict: accept, send-back${targets.length > 0 ? ` (target one of: ${targets.join(', ')})` : ' (no target allowed here)'} or escalate.`];
  }
  if (node !== undefined) {
    return [`Role: you are the ${node.function} node ${node.id} ${who}.`, ...(node.out ?? []).map((o) => outputLine(o, i.delta)), 'End with mcp__fleet__fleet_handoff.'];
  }
  return [`Role: you are node ${task.node} ${who}.`, task.fn === 'check' ? 'End with mcp__fleet__fleet_verdict.' : 'End with mcp__fleet__fleet_handoff.'];
}
