// Cross-references between config files (STEP-1-PLAN §3 Item 2 "2b"; DESIGN §3 Accounts, §12).
// loadConfig runs these after every file has parsed. Each works on the loader's own maps (new per
// load) and reports through `err`, a ref error on the file that holds the dangling reference.

import { noCompletion } from '../policy/classify.ts';
import type { AgentType, Backend, EsaProfile, ProjectConfig, ResolvedAccount, ConfigError, TemplateDef } from './types.ts';

/** The script acts fleetd has a runner for (daemon/wire.ts registers exactly these); a `script:<n>` node names one. */
export const SCRIPT_NAMES = ['test', 'integrate', 'land', 'build', 'deploy', 'merge'] as const;
export type ScriptName = typeof SCRIPT_NAMES[number];
/** The outside statuses fleetd polls (an `external:<n>` check): CI only for now (owner, 2026-11-15; dependabot-like
 * sources may join later). */
export const EXTERNAL_NAMES = ['ci'] as const;

export type ErrFn = (file: string, kind: ConfigError['kind'], message: string) => void;
type Agent = AgentType & { backend: Backend };

/** Agent types: a local type's profile must exist (else the type is absent); local_equivalent must name a present local type (else it is dropped). */
export function checkAgents(agents: Map<string, Agent>, profiles: Record<string, EsaProfile>, err: ErrFn): void {
	for (const [name, a] of [...agents]) {
		if (a.backend !== 'esa' || a.profile === undefined) continue;
		if (!Object.hasOwn(profiles, a.profile)) {
			err(`agents/${name}.json`, 'ref', `profile "${a.profile}" is not in esa-profiles.json`);
			agents.delete(name);
		}
	}
	// D-P19(2): the ladder's types must end their roles: the judge gives verdicts at gates and on escalations and answers
	// questions (its rung is the first for both); Fable does both on its rung (templates/plan.ts rungPerformer).
	for (const name of ['judge', 'fable']) {
		const a = agents.get(name);
		const missing = a === undefined ? [] : ['fleet_verdict', 'fleet_answer'].filter((t) => !a.tools.includes(t));
		if (missing.length === 0) continue;
		err(`agents/${name}.json`, 'ref', `the ${name} type must list ${missing.join(' and ')}: it sits on the escalation ladder, which ends with a verdict or an answer`);
		agents.delete(name);
	}
	// 7g: a home bind under or over a writable one (any type's, or its own) is refused: whoever can write there can
	// plant a link between the launch check and the bind. The same path twice is the same dir, not a race.
	const norm = (p: string): string => (p.startsWith('~/') ? p.slice(2) : p).split('/').filter((s) => s !== '' && s !== '.').join('/');
	const writable = [...agents].flatMap(([name, a]) => (a.home_binds ?? []).filter((b) => b.writable === true).map((b) => ({ name, rel: norm(b.path) })));
	for (const [name, a] of [...agents]) {
		for (const b of a.home_binds ?? []) {
			const rel = norm(b.path);
			const w = writable.find((x) => x.rel.startsWith(`${rel}/`) || rel.startsWith(`${x.rel}/`));
			if (w === undefined) continue;
			err(`agents/${name}.json`, 'ref', `home bind ${b.path} is under or over ${w.name}'s writable home bind ${w.rel}`);
			agents.delete(name);
			break;
		}
	}
	for (const [name, a] of [...agents]) {
		const le = a.local_equivalent;
		if (le === undefined) continue;
		const good: string[] = [];
		for (const target of typeof le === 'string' ? [le] : le) {   // a list is G25's form; only bad entries are dropped
			const found = target === name ? undefined : agents.get(target);
			if (found !== undefined && found.backend === 'esa') {
				good.push(target);
				continue;
			}
			const why = found !== undefined ? 'is not a local type' : target === name ? 'is the type itself' : 'is not a loaded agent type';
			err(`agents/${name}.json`, 'ref', `local_equivalent "${target}" ${why}`);
		}
		if (good.length === (typeof le === 'string' ? 1 : le.length)) continue;
		const { local_equivalent: _drop, ...rest } = a;
		agents.set(name, good.length === 0 ? rest : { ...rest, local_equivalent: typeof le === 'string' ? le : good });
	}
}

/** Accounts (§3 Accounts): at most one engineer, and no name shared between accounts (case-insensitive). Every account stays. */
export function checkAccounts(accounts: ReadonlyMap<string, ResolvedAccount>, err: ErrFn): void {
	const engineers = [...accounts.values()].filter((a) => a.engineer === true).map((a) => a.name);
	if (engineers.length > 1) {
		for (const name of engineers)
			err(`accounts/${name}.json`, 'ref', `more than one account has engineer: true (${engineers.join(', ')}); at most one may`);
	}
	const byName = new Map<string, { shown: string; owners: Set<string> }>();
	for (const a of accounts.values()) {
		for (const n of a.names) {
			const k = n.toLowerCase();
			const slot = byName.get(k) ?? { shown: n, owners: new Set<string>() };
			slot.owners.add(a.name);
			byName.set(k, slot);
		}
	}
	for (const { shown, owners } of byName.values()) {
		if (owners.size < 2) continue;
		for (const owner of owners)
			err(`accounts/${owner}.json`, 'ref', `name "${shown}" is used by more than one account (${[...owners].join(', ')})`);
	}
	// D-P8: the uplink maps a Google subject to one account; a shared one would let either act as the other.
	const bySub = new Map<string, string[]>();
	for (const a of accounts.values()) if (a.google_sub !== undefined) bySub.set(a.google_sub, [...(bySub.get(a.google_sub) ?? []), a.name]);
	for (const owners of bySub.values()) {
		if (owners.length < 2) continue;
		for (const owner of owners) err(`accounts/${owner}.json`, 'ref', `google_sub is used by more than one account (${owners.join(', ')})`);
	}
}

/** Projects: the account must be loaded (else the project is absent). */
export function checkProjects(projects: Map<string, ProjectConfig>, accounts: ReadonlyMap<string, unknown>, err: ErrFn): void {
	for (const [key, p] of [...projects]) {
		if (accounts.has(p.account)) continue;
		err(`projects/${key}.json`, 'ref', `account "${p.account}" is not a loaded account`);
		projects.delete(key);
	}
}

/**
 * D-P19(2): a template whose agent- or judge-performed node would be offered no completing tool (only fleet_escalate)
 * is dropped with a ref error, since every attempt there would climb the ladder (`by: judge` on a produce node, a check
 * by a type that lists no fleet_handoff, ...).
 */
export function checkTemplatePerformers(templates: Map<string, TemplateDef>, agents: Map<string, Agent>, err: ErrFn): void {
	for (const [name, t] of [...templates]) {
		// a script fleetd has no runner for would leave the node ready forever; an unknown external would poll CI under another name
		const unknown = t.nodes.find((n) => (n.by?.startsWith('script:') && !(SCRIPT_NAMES as readonly string[]).includes(n.by.slice(7)))
			|| (n.by?.startsWith('external:') && !(EXTERNAL_NAMES as readonly string[]).includes(n.by.slice(9))));
		if (unknown !== undefined) {
			const known = unknown.by!.startsWith('script:') ? SCRIPT_NAMES : EXTERNAL_NAMES;
			err(`templates/${name}.json`, 'ref', `node ${unknown.id}: fleetd has no runner for ${unknown.by} (known: ${known.join(', ')})`);
			templates.delete(name);
			continue;
		}
		for (const n of t.nodes) {
			const type = n.by === undefined || n.by === 'user' || n.by.includes(':') ? undefined : agents.get(n.by);
			// D-P7 (owner, 2026-11-15): `ask_rung` routes the node's questions, so its performer must be able to ask
			const why = n.ask_rung !== undefined && type?.tools.includes('fleet_ask') !== true
				? `ask_rung is set but ${type === undefined ? `the node is not performed by a loaded agent type (by: ${n.by ?? 'none'})` : `agent type ${n.by} does not list fleet_ask`}`
				: type === undefined ? undefined
				: noCompletion(type, { node: n.id, fn: n.function, performer: { kind: n.by === 'judge' ? 'judge' : 'agent' } });
			if (why === undefined) continue;
			err(`templates/${name}.json`, 'ref', `node ${n.id}: ${why}`);
			templates.delete(name);
			break;
		}
	}
}
