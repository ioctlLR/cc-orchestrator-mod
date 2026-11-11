// Tool-call classification (STEP-1-PLAN §2.5, §3 5a "classify"; DESIGN §10).
//
// classify(call, backend) maps a raw tool name and input to a Classified: the kind
// (file-read | file-write | bash | mcp | fleet | ask | other) with the paths and
// patterns the evaluator checks. Names are per backend: Claude's names on 'claude',
// pi's on 'esa'; the other set is 'other'. `mcp__*` classifies on both. The fleet
// tools are a closed set per backend (DESIGN §10): on 'claude' the agent-role stubs
// and the mod's git tools; on 'esa' the result tools and `ask_parent` (D-P19(2): which of them a type
// may call is the evaluator's, from the type's `tools`). `fleet_ask`
// and `ask_parent` are 'ask', the rest 'fleet'. `paths` are exactly as the input
// gives them (classify knows no worktree; evaluate resolves them). A search tool
// with no `path` searches the worktree: paths ['.']. `patterns` are the path-like
// glob patterns (Glob's and find's `pattern`); Grep's and grep's `pattern` is a
// regex, not a path, so it is not one. A path or pattern present but not a string is
// 'malformed' (evaluate denies it); a missing required path is '' (also denied), a
// missing search path '.' and a missing pattern ''.

import type { Backend } from '../config/types.ts';
import type { ToolCall } from './evaluate.ts';
import { ESCALATION_NODE, QUESTION_NODE } from '../templates/ladder.ts';

export type Classified =
	| { kind: 'file-read'; paths: string[]; patterns: string[] }
	| { kind: 'file-write'; paths: string[] }
	| { kind: 'bash'; command: string }
	| { kind: 'mcp'; server: string; tool: string }
	| { kind: 'fleet' }
	| { kind: 'ask' }
	| { kind: 'other' }
	| { kind: 'malformed'; reason: string };

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** Thrown for a path or pattern present but not a string; classify turns it into 'malformed'. */
class Malformed extends Error {}

/** A path-like argument: the string, `missing` when absent, Malformed when another type. */
function arg(input: Record<string, unknown>, key: string, missing: string): string {
	const v = input[key];
	if (v === undefined) return missing;
	if (typeof v !== 'string') throw new Malformed(`${key} is not a string`);
	return v;
}

/** `mcp__<server>__<tool>`: server is the text up to the next `__`. */
function mcpOf(tool: string): { server: string; tool: string } | undefined {
	if (!tool.startsWith('mcp__')) return undefined;
	const rest = tool.slice('mcp__'.length);
	const i = rest.indexOf('__');
	if (i < 0) return undefined;
	return { server: rest.slice(0, i), tool: rest.slice(i + '__'.length) };
}

/** The closed fleet sets per backend (DESIGN §10); ask tools are 'ask', the rest 'fleet'. */
/** The mod's git tools (Claude only: ESA has no caller-defined tool that does not end the job). */
export const GIT_TOOLS: ReadonlySet<string> = new Set(['fleet_git_log', 'fleet_git_diff', 'fleet_git_show', 'fleet_git_status']);
/** The tools that end a task (D-P19(2)). */
export const ENDING_TOOLS: ReadonlySet<string> = new Set(['fleet_handoff', 'fleet_verdict', 'fleet_answer', 'fleet_escalate']);
/** Every fleet tool a type's `tools` may list by bare name (D-P19(2)); a type is offered only those it lists. */
export const FLEET_TOOLS: ReadonlySet<string> = new Set([...ENDING_TOOLS, 'fleet_ask', ...GIT_TOOLS]);
const CLAUDE_FLEET = new Set([...ENDING_TOOLS, ...GIT_TOOLS]);
const ESA_FLEET = ENDING_TOOLS;

/** What decides which fleet tools a task's performer may end it with (a TaskRow satisfies it). */
export interface FleetRole { node: string; fn: string | null; performer: { kind: string } | null }

/**
 * G19, D-P19(2): why this task's performer may not call `tool`, mirroring what the engine routes (routing.ts
 * planHandoff/planVerdict, plain.ts planEvent, ladder.ts planRungEvent/planAnswer): fleet_verdict at a judge-performed
 * check or on an escalation rung; fleet_answer on a question rung; fleet_handoff on an agent-performed template or
 * plain task, never on a rung. Undefined when it may. The one place both the launch (offeredFleetTools) and the gate
 * read.
 */
export function roleRefusal(tool: string, r: FleetRole): string | undefined {
  const rung = r.node === ESCALATION_NODE || r.node === QUESTION_NODE;
  switch (tool) {
    case 'fleet_verdict':
    case 'fleet_answer':
      if (r.fn !== 'check') return `${tool} is for a check node only; this task's function is ${r.fn ?? 'none'}`;
      if (tool === 'fleet_answer') return r.node === QUESTION_NODE ? undefined : 'fleet_answer answers a question, on a question rung only';
      if (r.node === QUESTION_NODE) return 'a question is answered (fleet_answer) or escalated, never given a verdict';
      return rung || r.performer?.kind === 'judge' ? undefined
        : 'fleet_verdict is for a judge\'s check or a rung; this check ends with fleet_handoff and its review';
    case 'fleet_handoff':
      if (rung) return 'a rung ends with fleet_verdict, fleet_answer or fleet_escalate, never a handoff';
      return r.performer?.kind === 'agent' ? undefined : 'fleet_handoff is for a task an agent type performs; a judge ends with fleet_verdict or fleet_escalate';
    case 'fleet_ask':
    case 'ask_parent':
      // ladder.ts: a rung ends with a verdict, an answer or an escalation; a question from a rung would open a question
      // at the judge rung, nesting it under the rung's own record.
      return rung ? 'a rung answers, gives a verdict or escalates; it does not ask' : undefined;
    default:
      return undefined;
  }
}

/**
 * D-P19(2): the fleet tools a type is offered for a task, by bare name, on either backend: those its `tools` lists
 * that the task's role allows (roleRefusal). In FLEET_TOOLS order.
 */
export function offeredFleetTools(type: { tools: readonly string[] }, role: FleetRole): string[] {
  return [...FLEET_TOOLS].filter((t) => type.tools.includes(t) && roleRefusal(t, role) === undefined);
}

/**
 * Why a task of this role, performed by this type, could never complete (its offered tools hold no ending but
 * fleet_escalate, so every attempt would climb the ladder); undefined when it can. Read at config load for template
 * nodes and at assign for a direct task.
 */
export function noCompletion(type: { name: string; tools: readonly string[] }, role: FleetRole): string | undefined {
  const done = offeredFleetTools(type, role).filter((t) => ENDING_TOOLS.has(t) && t !== 'fleet_escalate');
  if (done.length > 0) return undefined;
  return `agent type ${type.name} is offered no tool that completes a ${role.fn ?? 'task'} node performed by ${role.performer?.kind ?? 'nobody'} `
    + '(only fleet_escalate): list fleet_handoff for an agent-performed task; a judge gives verdicts on check nodes only';
}

/** A type's tools without the fleet tools: the engine's own (Claude's built-ins, pi's tools). */
export const builtinTools = (type: { tools: readonly string[] }): string[] => type.tools.filter((t) => !FLEET_TOOLS.has(t));
/** The agent role's tools as the mod lists them (DESIGN §10): `mcp__fleet__<name>`. */
const FLEET_PREFIX = 'mcp__fleet__';
/** The closed claude set reachable under the prefix: the fleet tools and fleet_ask. */
const CLAUDE_PREFIXED = new Set([...CLAUDE_FLEET, 'fleet_ask']);
/**
 * G61, G433 (STEP-2-PLAN 4d): the name the policy reads. On 'claude', `mcp__fleet__<x>` with <x> in the closed
 * claude fleet set is <x>; any other `mcp__fleet__<x>` is null (the gate denies it `fleet.unknown-tool`); every
 * other name, and every name on 'esa', is returned unchanged. The prefix is removed once, exactly, case-sensitively.
 */
export function fleetToolName(tool: string, backend: Backend): string | null {
	if (backend !== 'claude' || !tool.startsWith(FLEET_PREFIX)) return tool;
	const bare = tool.slice(FLEET_PREFIX.length);
	return CLAUDE_PREFIXED.has(bare) ? bare : null;
}

export function classify(call: ToolCall, backend: Backend): Classified {
	try {
		return classifyOrThrow(call, backend);
	} catch (e) {
		if (e instanceof Malformed) return { kind: 'malformed', reason: e.message };
		throw e;
	}
}

function classifyOrThrow(call: ToolCall, backend: Backend): Classified {
	const { input } = call;
	const tool = fleetToolName(call.tool, backend);
	// An unknown `mcp__fleet__` name on 'claude': never 'mcp' (a type's mcp list cannot make it an ask), never a built-in.
	if (tool === null) return { kind: 'other' };
	const mcp = mcpOf(tool);
	if (mcp) return { kind: 'mcp', ...mcp };
	if (tool === 'fleet_ask' && backend === 'claude') return { kind: 'ask' };
	if (tool === 'ask_parent' && backend === 'esa') return { kind: 'ask' };
	if (backend === 'claude' && CLAUDE_FLEET.has(tool)) return { kind: 'fleet' };
	if (backend === 'esa' && ESA_FLEET.has(tool)) return { kind: 'fleet' };

	if (backend === 'claude') {
		switch (tool) {
			case 'Read':
				return { kind: 'file-read', paths: [arg(input, 'file_path', '')], patterns: [] };
			case 'Write':
			case 'Edit':
			case 'MultiEdit':
				return { kind: 'file-write', paths: [arg(input, 'file_path', '')] };
			case 'NotebookEdit':
				return { kind: 'file-write', paths: [arg(input, 'notebook_path', '')] };
			case 'Glob':
				return { kind: 'file-read', paths: [arg(input, 'path', '.')], patterns: [arg(input, 'pattern', '')] };
			case 'Grep':
				return { kind: 'file-read', paths: [arg(input, 'path', '.')], patterns: [] };
			case 'Bash':
				return { kind: 'bash', command: str(input.command) ?? '' };
		}
		return { kind: 'other' };
	}

	switch (tool) {
		case 'read':
			return { kind: 'file-read', paths: [arg(input, 'path', '')], patterns: [] };
		case 'write':
		case 'edit':
			return { kind: 'file-write', paths: [arg(input, 'path', '')] };
		case 'grep':
			return { kind: 'file-read', paths: [arg(input, 'path', '.')], patterns: [] };
		case 'find':
			return { kind: 'file-read', paths: [arg(input, 'path', '.')], patterns: [arg(input, 'pattern', '')] };
		case 'ls':
			return { kind: 'file-read', paths: [arg(input, 'path', '.')], patterns: [] };
		case 'bash':
			return { kind: 'bash', command: str(input.command) ?? '' };
	}
	return { kind: 'other' };
}
