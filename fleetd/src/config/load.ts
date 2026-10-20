// loadConfig: read the config dir into a FleetConfig (STEP-1-PLAN §2.2, §3 Item 2 "2b"; DESIGN §12; G3, G18, G31).
// Synchronous and never fatal: every bad, missing or unreadable file becomes one ConfigError and the
// rest still load. Rules the plan leaves open are pinned in the header of test/config/load.test.ts.
//
// Only the files named below are ever opened. router.key, tokens/ and accounts/<name>.{token,github}
// are not listed, let alone read (G28, §2b).
//
// `loadSnapshot` is the watcher's entry: with `prev` (the last good snapshot) a changed file that is
// now bad keeps its previous entity; it also returns the text of every file read, so the watcher can
// tell which files really changed.

import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { log } from '../util/log.ts';
import { parseFile, type FileKind } from './schemas.ts';
import { checkAccounts, checkAgents, checkProjects } from './refs.ts';
import type {
	AgentType, Backend, ConfigError, EndpointsConfig, EsaProfile, FleetConfig, LoopsConfig, MergeConfig,
	PolicyConfig, ProjectConfig, ResolvedAccount, TemplateDef, UserResolver,
} from './types.ts';

export type ValidateTemplates = (all: ReadonlyMap<string, TemplateDef>, agentTypes: ReadonlySet<string>) =>
	{ accepted: Map<string, TemplateDef>; errors: { name: string; reason: string }[] };

export interface LoadDeps {
	users: UserResolver;
	fleetUid: number;
	dev: boolean;
	validateTemplates?: ValidateTemplates;
}

export interface Loaded {
	cfg: FleetConfig;
	/** config-dir-relative path → contents of every file the loader read ('' for a file only listed, a marker for an unreadable one). */
	texts: Map<string, string>;
}

type Agent = AgentType & { backend: Backend };
type Project = ProjectConfig & { merge?: MergeConfig };

const STEM = /^[A-Za-z0-9._-]+$/;   // the esa-profiles key rule
const MERGE_SUFFIX = '.merge.json';
const NO_FILE = Symbol('no file');

/** Every default of a kind whose fields all have one (policy, loops): the schema's parse of {}. */
function defaultsOf<T>(kind: 'policy' | 'loops'): T {
	const r = parseFile(kind, '{}');
	if (!r.ok) throw new Error(`${kind} schema has a required field: ${r.message}`);
	return r.value as T;
}

export function loadConfig(dir: string, deps: LoadDeps): FleetConfig {
	return loadSnapshot(dir, deps).cfg;
}

export function emptyEndpoints(): EndpointsConfig {
	return {
		'llama-router': { backend: 'esa', base_url: 'http://localhost:11434/v1', models: {} },
		anthropic: { backend: 'claude', auth: 'oauth-token', models: {} },
	};
}

export function loadSnapshot(dir: string, deps: LoadDeps, prev?: FleetConfig): Loaded {
	return new Loader(resolve(dir), deps, prev).run();
}

class Loader {
	readonly errors: ConfigError[] = [];
	readonly texts = new Map<string, string>();

	readonly root: string;
	readonly deps: LoadDeps;
	readonly prev: FleetConfig | undefined;

	constructor(root: string, deps: LoadDeps, prev: FleetConfig | undefined) {
		this.root = root;
		this.deps = deps;
		this.prev = prev;
	}

	err = (file: string, kind: ConfigError['kind'], message: string): void => {
		this.errors.push({ file, kind, message });
	};

	run(): Loaded {
		const { prev } = this;

		const endpoints = this.singleton<EndpointsConfig>('endpoints.json', 'endpoints', false, prev?.endpoints, emptyEndpoints);
		const esaProfiles = this.singleton<Record<string, EsaProfile>>('esa-profiles.json', 'esa-profiles', true, prev?.esaProfiles, () => ({}));
		const policy = this.singleton<PolicyConfig>('policy.json', 'policy', true, prev?.policy, () => defaultsOf<PolicyConfig>('policy'));
		const loops = this.singleton<LoopsConfig>('loops.json', 'loops', true, prev?.loops, () => defaultsOf<LoopsConfig>('loops'));

		// accounts: file stem is the name; then unix_user → uid
		const prevAccounts = prev && new Map([...prev.accounts].map(([k, { uid: _uid, ...rest }]) => [k, rest]));
		const accountValues = this.named<Omit<ResolvedAccount, 'uid'>>('accounts', 'accounts', prevAccounts, false);
		const accounts = new Map<string, ResolvedAccount>();
		for (const [stem, value] of accountValues) accounts.set(stem, this.resolveUser({ ...value, name: stem }));
		checkAccounts(accounts, this.err);

		// agent types, then their references
		const agents = this.named<Agent>('agents', 'agents', prev?.agents, true);
		checkAgents(agents, esaProfiles, this.err);

		// templates: shape here, meaning in 4a's validator
		const all = this.named<TemplateDef>('templates', 'templates', prev?.templates, true);
		const templates = this.validateTemplates(all, new Set(agents.keys()));

		const projects = this.loadProjects(accounts);
		const skills = this.loadSkills();

		const cfg: FleetConfig = {
			accounts, endpoints, agents, templates, loops, policy, projects, esaProfiles, skills,
			errors: this.errors,
		};
		return { cfg, texts: this.texts };
	}

	// ---- reading ----

	private read(rel: string): string | typeof NO_FILE | { io: string } {
		try {
			const text = readFileSync(join(this.root, rel), 'utf8');
			this.texts.set(rel, text);
			return text;
		} catch (e) {
			const code = (e as NodeJS.ErrnoException).code;
			if (code === 'ENOENT') return NO_FILE;
			const message = e instanceof Error ? e.message : String(e);
			this.texts.set(rel, `\0io:${message}`);
			return { io: message };
		}
	}

	/** Read and parse one file; records the error (parse, schema or io) and returns undefined when it is bad. */
	private parse(rel: string, kind: FileKind): { value: any } | typeof NO_FILE | undefined {
		const text = this.read(rel);
		if (text === NO_FILE) return NO_FILE;
		if (typeof text !== 'string') {
			this.err(rel, 'io', `cannot read file: ${text.io}`);
			return undefined;
		}
		const r = parseFile(kind, text);
		if (r.ok) return { value: r.value };
		this.err(rel, r.message.startsWith('invalid JSON') ? 'parse' : 'schema', r.message);
		return undefined;
	}

	/** Names of the visible regular files in a directory (sorted) with the extension; [] when the directory is missing. */
	private files(relDir: string, ext: string): string[] {
		let entries;
		try {
			entries = readdirSync(join(this.root, relDir), { withFileTypes: true });
		} catch (e) {
			const code = (e as NodeJS.ErrnoException).code;
			if (code !== 'ENOENT' && code !== 'ENOTDIR') this.err(relDir, 'io', `cannot list directory: ${e instanceof Error ? e.message : String(e)}`);
			return [];
		}
		return entries
			.filter((d) => (d.isFile() || d.isSymbolicLink()) && !d.name.startsWith('.') && d.name.endsWith(ext) && d.name.length > ext.length)
			.map((d) => d.name)
			.sort();
	}

	private subdirs(relDir: string): string[] {
		try {
			return readdirSync(join(this.root, relDir), { withFileTypes: true })
				.filter((d) => d.isDirectory() && !d.name.startsWith('.'))
				.map((d) => d.name)
				.sort();
		} catch {
			return [];
		}
	}

	// ---- per kind ----

	/** `<dir>/<stem>.json` files → stem → parsed value; a bad file keeps `prev`'s entity for that stem. */
	private named<T>(dir: string, kind: FileKind, prev: ReadonlyMap<string, T> | undefined, nameIsStem: boolean): Map<string, T> {
		const out = new Map<string, T>();
		for (const f of this.files(dir, '.json')) {
			const stem = f.slice(0, -'.json'.length);
			const rel = `${dir}/${f}`;
			if (!STEM.test(stem)) {
				this.texts.set(rel, '');
				this.err(rel, 'schema', `"${stem}" is not a valid name (letters, digits, '.', '_' and '-' only)`);
				continue;
			}
			const r = this.parse(rel, kind);
			if (r !== undefined && r !== NO_FILE && nameIsStem && r.value.name !== stem) {
				this.err(rel, 'schema', `name "${String(r.value.name)}" must equal the file name "${stem}"`);
			} else if (r !== undefined && r !== NO_FILE) {
				out.set(stem, r.value as T);
				continue;
			}
			const old = prev?.get(stem);
			if (old !== undefined) out.set(stem, old);
		}
		return out;
	}

	/** A single file: a bad one keeps `prev` (else the defaults); a missing one is the defaults, plus an io error unless optional. */
	private singleton<T>(rel: string, kind: FileKind, optional: boolean, prev: T | undefined, defaults: () => T): T {
		const r = this.parse(rel, kind);
		if (r === undefined) return prev ?? defaults();
		if (r === NO_FILE) {
			if (!optional) {
				this.err(rel, 'io', 'file not found');
				return prev ?? defaults();
			}
			return defaults();
		}
		return r.value as T;
	}

	private resolveUser(account: Omit<ResolvedAccount, 'uid'> & { name: string }): ResolvedAccount {
		const file = `accounts/${account.name}.json`;
		if (account.unix_user === undefined) return account;
		let uid: number | undefined;
		try {
			uid = this.deps.users.uidOf(account.unix_user);
		} catch (e) {
			log('warn', 'user lookup failed', { user: account.unix_user, error: e });
		}
		if (uid === undefined) {
			this.err(file, 'ref', `unix_user "${account.unix_user}" is not a known user`);
			return account;
		}
		if (uid === this.deps.fleetUid && !this.deps.dev) {
			this.err(file, 'rejected', `unix_user "${account.unix_user}" has fleetd's own uid (${uid}); only --dev accepts that`);
			return account;
		}
		return { ...account, uid };
	}

	private validateTemplates(all: Map<string, TemplateDef>, agentTypes: ReadonlySet<string>): Map<string, TemplateDef> {
		const validate = this.deps.validateTemplates;
		if (validate === undefined) return new Map(all);
		try {
			const { accepted, errors } = validate(all, agentTypes);
			for (const { name, reason } of errors) this.err(`templates/${name}.json`, 'schema', `template "${name}": ${reason}`);
			return new Map(accepted);
		} catch (e) {
			this.err('templates', 'schema', `template validation failed: ${e instanceof Error ? e.message : String(e)}`);
			return new Map();
		}
	}

	private loadProjects(accounts: ReadonlyMap<string, ResolvedAccount>): Map<string, Project> {
		const projects = new Map<string, ProjectConfig>();
		const merges = new Map<string, { rel: string; value: MergeConfig } | { rel: string }>();
		const projectFiles = new Set<string>();

		const walk = (relDir: string, depth: number): void => {
			for (const f of this.files(relDir, '.json')) {
				const rel = `${relDir}/${f}`;
				const segs = rel.split('/').slice(1);   // under projects/
				if (depth !== 2) {
					this.texts.set(rel, '');
					this.err(rel, 'schema', 'a project file must be projects/<source>/<org>/<repo>.json');
					continue;
				}
				const isMerge = f.endsWith(MERGE_SUFFIX);
				const repo = f.slice(0, -(isMerge ? MERGE_SUFFIX : '.json').length);
				const key = `${segs[0]}/${segs[1]}/${repo}`;
				if (!segs.slice(0, 2).concat(repo).every((s) => STEM.test(s))) {
					this.texts.set(rel, '');
					this.err(rel, 'schema', `"${key}" is not a valid project path (letters, digits, '.', '_' and '-' only)`);
					continue;
				}
				if (isMerge) {
					const r = this.parse(rel, 'merge');
					if (r !== undefined && r !== NO_FILE) merges.set(key, { rel, value: r.value as MergeConfig });
					else merges.set(key, { rel });
				} else {
					projectFiles.add(key);
					const r = this.parse(rel, 'projects');
					if (r !== undefined && r !== NO_FILE) projects.set(key, { key, ...(r.value as Omit<ProjectConfig, 'key'>) });
					else {
						const old = this.prev?.projects.get(key);
						if (old !== undefined) { const { merge: _m, ...rest } = old; projects.set(key, rest); }
					}
				}
			}
			for (const d of this.subdirs(relDir)) walk(`${relDir}/${d}`, depth + 1);
		};
		walk('projects', 0);

		checkProjects(projects, accounts, this.err);

		const out = new Map<string, Project>();
		for (const [key, p] of projects) out.set(key, p);
		for (const [key, m] of merges) {
			if (!projectFiles.has(key)) {
				this.err(m.rel, 'ref', `merge file has no project file projects/${key}.json`);
				continue;
			}
			const p = out.get(key);
			if (p === undefined) continue;
			const merge = 'value' in m ? m.value : this.prev?.projects.get(key)?.merge;   // a bad merge file keeps the last good one
			if (merge !== undefined) out.set(key, { ...p, merge });
		}
		return out;
	}

	private loadSkills(): Map<string, string> {
		const skills = new Map<string, string>();
		for (const f of this.files('skills', '.md')) {
			const stem = f.slice(0, -'.md'.length);
			const rel = `skills/${f}`;
			this.texts.set(rel, '');   // listed, never read
			if (!STEM.test(stem)) {
				this.err(rel, 'schema', `"${stem}" is not a valid name (letters, digits, '.', '_' and '-' only)`);
				continue;
			}
			skills.set(stem, join(this.root, rel));
		}
		return skills;
	}
}
