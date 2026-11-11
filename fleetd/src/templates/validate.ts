// Template validation and registry (STEP-1-PLAN.md §2.4 "Traversal", §3 Item 4 "4a"; DESIGN §0, §4 Templates).
//
// The semantic layer on top of an already shape-valid TemplateDef (2a's parseFile rejects unknown
// functions, bad rounds, malformed spawn keys, unknown keys, missing required fields). One small
// function per rule, called in a fixed order from validateTemplate; the first rule broken wins and
// is reported as `<code>: <free text>` naming the offender. validateTemplates applies it to a whole
// set, repeating to a fixpoint so a template whose spawn or parent names a rejected template is
// rejected too.

import type { NodeDef, TemplateDef } from '../config/types.ts';

const NEEDS_BY: ReadonlySet<NodeDef['function']> = new Set(['produce', 'check', 'revise', 'act']);

const fail = (code: string, text: string): string => `${code}: ${text}`;

// duplicate-node: two nodes share an id.
function checkDuplicateNode(t: TemplateDef): string | null {
	const seen = new Set<string>();
	for (const n of t.nodes) {
		if (seen.has(n.id)) return fail('duplicate-node', `node id ${n.id} is used twice`);
		seen.add(n.id);
	}
	return null;
}

// by-missing: a produce, check, revise or act node has no `by` (spawn and join nodes need none).
function checkByMissing(t: TemplateDef): string | null {
	for (const n of t.nodes) if (NEEDS_BY.has(n.function) && n.by === undefined)
		return fail('by-missing', `node ${n.id} has no by`);
	return null;
}

// by-unknown: `by` is not an agent type, `judge`, `user`, `script:<n>` or `external:<n>` with <n> non-empty.
function checkByUnknown(t: TemplateDef, agentTypes: ReadonlySet<string>): string | null {
	for (const n of t.nodes) {
		if (n.by === undefined) continue;
		const ok = agentTypes.has(n.by) || n.by === 'judge' || n.by === 'user'
			|| /^script:.+$/.test(n.by) || /^external:.+$/.test(n.by);
		if (!ok) return fail('by-unknown', `node ${n.id} is performed by unknown ${n.by}`);
		// D-P19(2): the haiku type runs only fleetd's Haiku calls and lists no tool that ends a task.
		if (n.by === 'haiku') return fail('by-unknown', `node ${n.id} is performed by haiku, which runs only fleetd's Haiku calls, never a task`);
	}
	return null;
}

// in-unproduced: an `in` artifact is neither the template's `input` nor in the `out` of a node
// earlier in list order.
function checkInUnproduced(t: TemplateDef): string | null {
	const produced = new Set<string>([t.input]);
	for (const n of t.nodes) {
		for (const a of n.in ?? []) if (!produced.has(a))
			return fail('in-unproduced', `node ${n.id} reads ${a} which no earlier node produces`);
		for (const a of n.out ?? []) produced.add(a);
	}
	return null;
}

// send-back-not-check: `send_back` on a node whose function is not check.
function checkSendBackNotCheck(t: TemplateDef): string | null {
	for (const n of t.nodes) if (n.send_back !== undefined && n.function !== 'check')
		return fail('send-back-not-check', `node ${n.id} is not a check`);
	return null;
}

// send-back-unknown: a `send_back` target is not a node of the template.
function checkSendBackUnknown(t: TemplateDef): string | null {
	const ids = new Set(t.nodes.map((n) => n.id));
	for (const n of t.nodes) for (const target of n.send_back ?? []) if (!ids.has(target))
		return fail('send-back-unknown', `node ${n.id} sends back to unknown node ${target}`);
	return null;
}

// send-back-order: a non-revise `send_back` target is not earlier in list order than the check
// (itself included); a revise target (entered only by a send-back, G4, so its own position does not
// matter) is refused when its `returns_to` names a node later than the check, i.e. the loop would
// skip forward. A revise target whose `returns_to` is absent or names no node is left to the
// returns-to-* rules, not this one.
function checkSendBackOrder(t: TemplateDef): string | null {
	const pos = new Map(t.nodes.map((n, i) => [n.id, i] as const));
	for (const [ci, c] of t.nodes.entries()) {
		for (const target of c.send_back ?? []) {
			const ti = pos.get(target);
			if (ti === undefined) continue; // send-back-unknown's
			const tn = t.nodes[ti]!;
			if (tn.function !== 'revise') {
				if (ti >= ci) return fail('send-back-order', `node ${c.id} sends back to ${target}, not earlier in list order`);
			} else {
				const ri = pos.get(tn.returns_to ?? '');
				if (ri !== undefined && ri > ci)
					return fail('send-back-order', `node ${c.id} sends back to revise ${target} whose returns_to ${tn.returns_to} is later than the check`);
			}
		}
	}
	return null;
}

// returns-to-missing: a revise node has no `returns_to`.
function checkReturnsToMissing(t: TemplateDef): string | null {
	for (const n of t.nodes) if (n.function === 'revise' && n.returns_to === undefined)
		return fail('returns-to-missing', `revise node ${n.id} has no returns_to`);
	return null;
}

// returns-to-not-check: `returns_to` names a node that is not a check of the template (or no node).
function checkReturnsToNotCheck(t: TemplateDef): string | null {
	const byId = new Map(t.nodes.map((n) => [n.id, n] as const));
	for (const n of t.nodes) {
		if (n.function !== 'revise' || n.returns_to === undefined) continue;
		const target = byId.get(n.returns_to);
		if (target === undefined || target.function !== 'check')
			return fail('returns-to-not-check', `revise node ${n.id} returns to ${n.returns_to}, not a check`);
	}
	return null;
}

// commit-not-gate: `commit: true` on a node that is not a check performed by `judge` (§0 gate).
function checkCommitNotGate(t: TemplateDef): string | null {
	for (const n of t.nodes) if (n.commit === true && !(n.function === 'check' && n.by === 'judge'))
		return fail('commit-not-gate', `node ${n.id} is not a judge check`);
	return null;
}

// spawn-missing: a spawn node has no `spawn`.
function checkSpawnMissing(t: TemplateDef): string | null {
	for (const n of t.nodes) if (n.function === 'spawn' && n.spawn === undefined)
		return fail('spawn-missing', `spawn node ${n.id} has no spawn`);
	return null;
}

// spawn-template-missing: `spawn.template` is not in `all`.
function checkSpawnTemplateMissing(t: TemplateDef, all: ReadonlyMap<string, TemplateDef>): string | null {
	for (const n of t.nodes) if (n.spawn !== undefined && !all.has(n.spawn.template))
		return fail('spawn-template-missing', `spawn node ${n.id} names template ${n.spawn.template}`);
	return null;
}

// join-not-spawn: a join node's `join` is absent, names no node, or names a node that is not a spawn.
function checkJoinNotSpawn(t: TemplateDef): string | null {
	const byId = new Map(t.nodes.map((n) => [n.id, n] as const));
	for (const n of t.nodes) {
		if (n.function !== 'join') continue;
		const target = n.join === undefined ? undefined : byId.get(n.join);
		if (target === undefined || target.function !== 'spawn')
			return fail('join-not-spawn', `join node ${n.id} does not join a spawn node`);
	}
	return null;
}

// parent-missing: `parent.template` is not in `all`.
function checkParentMissing(t: TemplateDef, all: ReadonlyMap<string, TemplateDef>): string | null {
	if (t.parent !== undefined && !all.has(t.parent.template))
		return fail('parent-missing', `parent template ${t.parent.template} is not in the set`);
	return null;
}

// parent-spawn-node: `parent.spawn_node` is not a node of the parent, not a spawn node, or a spawn
// of a template other than t.name (G5).
function checkParentSpawnNode(t: TemplateDef, all: ReadonlyMap<string, TemplateDef>): string | null {
	if (t.parent === undefined) return null;
	const parent = all.get(t.parent.template);
	if (parent === undefined) return null; // parent-missing's
	const node = parent.nodes.find((n) => n.id === t.parent!.spawn_node);
	if (node === undefined || node.function !== 'spawn' || node.spawn?.template !== t.name)
		return fail('parent-spawn-node', `parent ${t.parent.template} has no spawn node ${t.parent.spawn_node} of ${t.name}`);
	return null;
}

// approval-not-user-check: `approval` on a node that is not a check performed by `user` (G15).
function checkApprovalNotUserCheck(t: TemplateDef): string | null {
	for (const n of t.nodes) if (n.approval !== undefined && !(n.function === 'check' && n.by === 'user'))
		return fail('approval-not-user-check', `node ${n.id} is not a user check`);
	return null;
}

/**
 * The per-template check. null when t is valid; otherwise ONE reason string (the first rule broken).
 * `all` maps template name → def and is what the cross-template rules (spawn, parent) look names up
 * in; it may or may not contain t itself. Pure: never throws on a shape-valid def, never mutates.
 */
export function validateTemplate(
	t: TemplateDef,
	all: ReadonlyMap<string, TemplateDef>,
	agentTypes: ReadonlySet<string>,
): string | null {
	for (const rule of [
		() => checkDuplicateNode(t),
		() => checkByMissing(t),
		() => checkByUnknown(t, agentTypes),
		() => checkInUnproduced(t),
		() => checkSendBackNotCheck(t),
		() => checkSendBackUnknown(t),
		() => checkSendBackOrder(t),
		() => checkReturnsToMissing(t),
		() => checkReturnsToNotCheck(t),
		() => checkCommitNotGate(t),
		() => checkSpawnMissing(t),
		() => checkSpawnTemplateMissing(t, all),
		() => checkJoinNotSpawn(t),
		() => checkParentMissing(t, all),
		() => checkParentSpawnNode(t, all),
		() => checkApprovalNotUserCheck(t),
	]) {
		const reason = rule();
		if (reason !== null) return reason;
	}
	return null;
}

export interface TemplateSet {
	accepted: Map<string, TemplateDef>;
	errors: { name: string; reason: string }[];
}

/**
 * The one validation path: applies validateTemplate to each template against the surviving set,
 * repeating to a fixpoint — a template whose spawn or parent names a rejected template is rejected
 * too, with reason spawn-template-missing or parent-missing. `accepted` holds the survivors under
 * their keys; `errors` has exactly one entry per rejected template (order not pinned). Never
 * mutates `all`.
 */
export function validateTemplates(
	all: ReadonlyMap<string, TemplateDef>,
	agentTypes: ReadonlySet<string>,
): TemplateSet {
	// Monotone fixpoint: `present` is the lookup set, starting as the whole set. Each round validates
	// every still-present template against the set as it stood at the round's start, then removes
	// every rejected one; repeat until a round rejects nothing. A template is "missing" to its
	// referrers once it is rejected for any reason, so rejections cascade (spawn-template-missing /
	// parent-missing) to a fixpoint. Each round's reasons are computed against one fixed set, so the
	// result does not depend on the iteration order or on any reason string. What survives is
	// accepted; cycles among valid templates survive untouched. Never mutates `all`.
	const present = new Map(all);
	const rejected = new Map<string, string>();
	for (;;) {
		const round = new Map<string, string>();
		for (const [name, t] of present) {
			const reason = validateTemplate(t, present, agentTypes);
			if (reason !== null) round.set(name, reason);
		}
		if (round.size === 0) break;
		for (const [name, reason] of round) {
			present.delete(name);
			rejected.set(name, reason);
		}
	}
	const accepted = new Map<string, TemplateDef>();
	for (const [name, t] of present) accepted.set(name, t);
	const errors: TemplateSet['errors'] = [...rejected].map(([name, reason]) => ({ name, reason }));
	return { accepted, errors };
}
