// Cross-references between config files (STEP-1-PLAN §3 Item 2 "2b"; DESIGN §3 Accounts, §12).
// loadConfig runs these after every file has parsed. Each works on the loader's own maps (new per
// load) and reports through `err`, a ref error on the file that holds the dangling reference.

import type { AgentType, Backend, EsaProfile, ProjectConfig, ResolvedAccount, ConfigError } from './types.ts';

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
	for (const [name, a] of [...agents]) {
		const target = a.local_equivalent;
		if (target === undefined) continue;
		const found = target === name ? undefined : agents.get(target);
		if (found !== undefined && found.backend === 'esa') continue;
		const why = found !== undefined ? 'is not a local type' : target === name ? 'is the type itself' : 'is not a loaded agent type';
		err(`agents/${name}.json`, 'ref', `local_equivalent "${target}" ${why}`);
		const { local_equivalent: _drop, ...rest } = a;
		agents.set(name, rest);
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
}

/** Projects: the account must be loaded (else the project is absent). */
export function checkProjects(projects: Map<string, ProjectConfig>, accounts: ReadonlyMap<string, unknown>, err: ErrFn): void {
	for (const [key, p] of [...projects]) {
		if (accounts.has(p.account)) continue;
		err(`projects/${key}.json`, 'ref', `account "${p.account}" is not a loaded account`);
		projects.delete(key);
	}
}
