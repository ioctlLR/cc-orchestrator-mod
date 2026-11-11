// loadConfig: read the config dir into a FleetConfig (STEP-1-PLAN §2.2, §3 Item 2 "2b"; DESIGN §12; G3, G18, G31).
// Synchronous and never fatal: every bad, missing or unreadable file becomes one ConfigError and the
// rest still load. Rules the plan leaves open are pinned in the header of test/config/load.test.ts.
//
// Only the files named below are ever opened, plus the haiku type's prompt once any type declares local_equivalent
// (G522). router.key, tokens/ and accounts/<name>.{token,github}
// are not listed, let alone read (G28, §2b). A symbolic link is never followed (a link to router.key
// would otherwise put its text into an error), and no ConfigError message carries file content: JSON
// syntax errors are reduced to a position, and key names echoed by the schema are kept only when they
// look like identifiers.
//
// `loadSnapshot` is the watcher's entry: with `prev` (the last good snapshot) a changed file that is
// now bad keeps its previous entity; it also returns the text of every file read, so the watcher can
// tell which files really changed.

import { closeSync, constants, lstatSync, openSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { log } from '../util/log.ts';
import { parseFile, type FileKind } from './schemas.ts';
import { checkAccounts, checkAgents, checkProjects, checkTemplatePerformers } from './refs.ts';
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
type Parsed = { value: any } | typeof NO_FILE | undefined;   // undefined: bad, error recorded

const STEM = /^[A-Za-z0-9._-]+$/;   // the esa-profiles key rule
const MERGE_SUFFIX = '.merge.json';
const NO_FILE = Symbol('no file');

/** Every default of a kind whose fields all have one (policy, loops): the schema's parse of {}. */
function defaultsOf<T>(kind: 'policy' | 'loops'): T {
	const r = parseFile(kind, '{}');
	if (!r.ok) throw new Error(`${kind} schema has a required field: ${r.message}`);
	return r.value as T;
}

function emptyEndpoints(): EndpointsConfig {
	return {
		'llama-router': { backend: 'esa', base_url: 'http://localhost:11434/v1', models: {} },
		anthropic: { backend: 'claude', auth: 'oauth-token', models: {} },
	};
}

/** Names of the visible subdirectories of `<root>/<rel>` (sorted); symbolic links are not followed. [] when missing. */
export function listSubdirs(root: string, rel: string): string[] {
	try {
		return readdirSync(join(root, rel), { withFileTypes: true })
			.filter((d) => d.isDirectory() && !d.name.startsWith('.'))
			.map((d) => d.name)
			.sort();
	} catch {
		return [];
	}
}

export function loadConfig(dir: string, deps: LoadDeps): FleetConfig {
	return loadSnapshot(dir, deps).cfg;
}

export function loadSnapshot(dir: string, deps: LoadDeps, prev?: FleetConfig): Loaded {
	return new Loader(resolve(dir), deps, prev).run();
}

/** A parse message without file content: a JSON error is reduced to its position; echoed key names are kept only if identifier-like. */
function scrub(message: string): string {
	if (message.startsWith('invalid JSON')) {
		const at = /position (\d+)(?: \(line (\d+) column (\d+)\))?/.exec(message);
		if (at === null) return 'invalid JSON';
		return at[2] !== undefined ? `invalid JSON at line ${at[2]} column ${at[3]}` : `invalid JSON at position ${at[1]}`;
	}
	return message.replace(/(Unrecognized keys?: )([^\n]*)/g, (_m, head: string, list: string) =>
		head + list.replace(/"(?:[^"\\]|\\.)*"/g, (q) => (/^"[\w.-]{1,40}"$/.test(q) ? q : '"(name withheld)"')));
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
		this.checkHaiku(agents);

		// templates: shape here, meaning in 4a's validator
		const all = this.named<TemplateDef>('templates', 'templates', prev?.templates, true);
		const templates = this.validateTemplates(all, new Set(agents.keys()));
		checkTemplatePerformers(templates, agents, this.err);

		const projects = this.loadProjects(accounts);
		const skills = this.loadSkills();

		const cfg: FleetConfig = {
			accounts, endpoints, agents, templates, loops, policy, projects, esaProfiles, skills,
			errors: this.errors,
		};
		return { cfg, texts: this.texts };
	}

	/** G522, G575: steering's type choice reads the haiku type's prompt, so a type declaring local_equivalent needs both;
	 *  one ref error on each declaring type's file (read, not parse: an unreadable prompt is not also an io error). */
	private checkHaiku(agents: ReadonlyMap<string, Agent>): void {
		const declaring = [...agents].filter(([, a]) => a.local_equivalent !== undefined).map(([name]) => name);
		if (declaring.length === 0) return;
		const haiku = agents.get('haiku');
		const text = haiku === undefined ? NO_FILE : this.read(haiku.system_prompt_file);
		if (typeof text === 'string') return;
		const why = haiku === undefined
			? 'no haiku agent type is loaded'
			: `the haiku type's prompt ${haiku.system_prompt_file} ${text === NO_FILE ? 'is missing' : 'cannot be read'}`;
		for (const name of declaring) this.err(`agents/${name}.json`, 'ref', `local_equivalent needs the haiku type and its prompt for the type choice: ${why}`);
	}

	// ---- reading ----

	/** The file's text; NO_FILE when absent; { io } when unreadable. Never follows a symbolic link. */
	private read(rel: string): string | typeof NO_FILE | { io: string } {
		let fd: number | undefined;
		try {
			fd = openSync(join(this.root, rel), constants.O_RDONLY | constants.O_NOFOLLOW);
			const text = readFileSync(fd, 'utf8');
			this.texts.set(rel, text);
			return text;
		} catch (e) {
			const code = (e as NodeJS.ErrnoException).code;
			if (code === 'ENOENT') return NO_FILE;
			const message = code === 'ELOOP' ? 'is a symbolic link; links are not followed' : (e instanceof Error ? e.message : String(e));
			this.texts.set(rel, `\0io:${message}`);
			return { io: message };
		} finally {
			if (fd !== undefined) closeSync(fd);
		}
	}

	/** Read and parse one file; records the error (parse, schema or io) and returns undefined when it is bad. */
	private parse(rel: string, kind: FileKind): Parsed {
		const text = this.read(rel);
		if (text === NO_FILE) return NO_FILE;
		if (typeof text !== 'string') {
			this.err(rel, 'io', `cannot read file: ${text.io}`);
			return undefined;
		}
		const r = parseFile(kind, text);
		if (r.ok) return { value: r.value };
		this.err(rel, r.message.startsWith('invalid JSON') ? 'parse' : 'schema', scrub(r.message));
		return undefined;
	}

	private isLink(relDir: string): boolean {
		try { return lstatSync(join(this.root, relDir)).isSymbolicLink(); } catch { return false; }
	}

	/** A symbolic link to a directory inside `relDir` is an io error (it is not followed). */
	private reportLinkedDirs(relDir: string): void {
		let entries;
		try { entries = readdirSync(join(this.root, relDir), { withFileTypes: true }); } catch { return; }
		for (const d of entries) {
			if (!d.isSymbolicLink() || d.name.startsWith('.')) continue;
			try {
				if (!statSync(join(this.root, relDir, d.name)).isDirectory()) continue;
			} catch { continue; }
			this.err(`${relDir}/${d.name}`, 'io', 'is a symbolic link; links are not followed');
		}
	}

	/** Names of the visible files in a directory (sorted) with the extension; [] when the directory is missing. Links are reported, not returned. */
	private files(relDir: string, ext: string): string[] {
		let entries;
		try {
			if (this.isLink(relDir)) {
				this.err(relDir, 'io', 'is a symbolic link; links are not followed');
				return [];
			}
			entries = readdirSync(join(this.root, relDir), { withFileTypes: true });
		} catch (e) {
			const code = (e as NodeJS.ErrnoException).code;
			if (code !== 'ENOENT' && code !== 'ENOTDIR') this.err(relDir, 'io', `cannot list directory: ${e instanceof Error ? e.message : String(e)}`);
			return [];
		}
		const visible = entries.filter((d) => !d.name.startsWith('.') && d.name.endsWith(ext) && d.name.length > ext.length);
		for (const d of visible) {
			if (!d.isSymbolicLink()) continue;
			this.texts.set(`${relDir}/${d.name}`, '');
			this.err(`${relDir}/${d.name}`, 'io', 'is a symbolic link; links are not followed');
		}
		return visible.filter((d) => d.isFile()).map((d) => d.name).sort();
	}

	// ---- per kind ----

	/** `<dir>/<stem>.json` files → stem → parsed value; a bad file keeps `prev`'s entity for that stem. */
	private named<T>(dir: string, kind: FileKind, prev: ReadonlyMap<string, T> | undefined, nameIsStem: boolean): Map<string, T> {
		const out = new Map<string, T>();
		for (const f of this.files(dir, '.json')) {
			const stem = f.slice(0, -'.json'.length);
			const value = this.namedFile<T>(`${dir}/${f}`, stem, kind, nameIsStem);
			const kept = value !== undefined ? value : prev?.get(stem);
			if (kept !== undefined) out.set(stem, kept);
		}
		return out;
	}

	/** One entity file: its value, or undefined (with the error recorded) when the stem, JSON, schema or name is bad. */
	private namedFile<T>(rel: string, stem: string, kind: FileKind, nameIsStem: boolean): T | undefined {
		if (!STEM.test(stem)) {
			this.texts.set(rel, '');
			this.err(rel, 'schema', `"${stem}" is not a valid name (letters, digits, '.', '_' and '-' only)`);
			return undefined;
		}
		const r = this.parse(rel, kind);
		if (r === undefined || r === NO_FILE) return undefined;
		if (nameIsStem && r.value.name !== stem) {
			this.err(rel, 'schema', `name must equal the file name "${stem}"`);
			return undefined;
		}
		return r.value as T;
	}

	/** A single file: a bad one keeps `prev` (else the defaults); a missing one is the defaults, plus an io error unless optional. */
	private singleton<T>(rel: string, kind: FileKind, optional: boolean, prev: T | undefined, defaults: () => T): T {
		const r = this.parse(rel, kind);
		if (r === undefined) return prev ?? defaults();
		if (r === NO_FILE) {
			if (optional) return defaults();
			this.err(rel, 'io', 'file not found');
			return prev ?? defaults();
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

	/**
	 * 4a's whole-set check (G3). A template it rejects keeps its last good version, and a validator that throws keeps all
	 * of them, but only what the validator accepts on a second pass over those versions (an agent type they use may be gone).
	 */
	private validateTemplates(all: Map<string, TemplateDef>, agentTypes: ReadonlySet<string>): Map<string, TemplateDef> {
		const validate = this.deps.validateTemplates;
		if (validate === undefined) return new Map(all);
		const lastGood = this.prev?.templates ?? new Map<string, TemplateDef>();
		const first = this.runValidator(validate, all, agentTypes);
		if ('thrown' in first) {
			this.err('templates', 'schema', `template validation failed: ${first.thrown}`);
			if (lastGood.size === 0) return new Map();
			const again = this.runValidator(validate, new Map(lastGood), agentTypes);
			if ('thrown' in again) return new Map();
			this.reportRejections(again.errors, new Set(), again.accepted, lastGood);
			return new Map(again.accepted);
		}
		const restored = new Map(first.accepted);
		for (const { name } of first.errors) {
			const old = lastGood.get(name);
			if (old !== undefined) restored.set(name, old);
		}
		const final = restored.size === first.accepted.size ? first : this.runValidator(validate, restored, agentTypes);
		if ('thrown' in final) {
			this.reportRejections(first.errors, new Set(), first.accepted, lastGood);
			this.err('templates', 'schema', `template validation failed: ${final.thrown}`);
			return new Map(first.accepted);
		}
		const seen = this.reportRejections(first.errors, new Set(), final.accepted, lastGood);
		if (final !== first) this.reportRejections(final.errors, seen, final.accepted, lastGood);
		return new Map(final.accepted);
	}

	private runValidator(
		validate: ValidateTemplates, all: ReadonlyMap<string, TemplateDef>, agentTypes: ReadonlySet<string>,
	): ReturnType<ValidateTemplates> | { thrown: string } {
		try {
			return validate(all, agentTypes);
		} catch (e) {
			return { thrown: e instanceof Error ? e.message : String(e) };
		}
	}

	/** One schema error per rejected template not already reported; says when its last good version stays. */
	private reportRejections(
		errors: { name: string; reason: string }[], seen: Set<string>,
		kept: ReadonlyMap<string, TemplateDef>, lastGood: ReadonlyMap<string, TemplateDef>,
	): Set<string> {
		for (const { name, reason } of errors) {
			if (seen.has(name)) continue;
			seen.add(name);
			const stays = kept.has(name) && kept.get(name) === lastGood.get(name);
			this.err(`templates/${name}.json`, 'schema', `template "${name}": ${reason}${stays ? ' (keeping the last good version)' : ''}`);
		}
		return seen;
	}

	private loadProjects(accounts: ReadonlyMap<string, ResolvedAccount>): Map<string, Project> {
		const projects = new Map<string, ProjectConfig>();
		const merges = new Map<string, { rel: string; value?: MergeConfig }>();
		const projectFiles = new Set<string>();

		const visit = (relDir: string, depth: number): void => {
			const linked = this.isLink(relDir);
			for (const f of this.files(relDir, '.json')) {
				const entry = this.projectEntry(`${relDir}/${f}`, f, depth);
				if (entry === undefined) continue;
				if (entry.merge) {
					merges.set(entry.key, this.mergeOf(entry.rel));
				} else {
					projectFiles.add(entry.key);
					const p = this.projectOf(entry.rel, entry.key);
					if (p !== undefined) projects.set(entry.key, p);
				}
			}
			if (linked) return;
			this.reportLinkedDirs(relDir);
			for (const d of listSubdirs(this.root, relDir)) visit(`${relDir}/${d}`, depth + 1);
		};
		visit('projects', 0);

		checkProjects(projects, accounts, this.err);
		return this.attachMerges(projects, merges, projectFiles);
	}

	/** Classify a file under projects/: its key and whether it is a merge file; undefined (error recorded) at the wrong depth or with a bad name. */
	private projectEntry(rel: string, file: string, depth: number): { rel: string; key: string; merge: boolean } | undefined {
		if (depth !== 2) {
			this.texts.set(rel, '');
			this.err(rel, 'schema', 'a project file must be projects/<source>/<org>/<repo>.json');
			return undefined;
		}
		const merge = file.endsWith(MERGE_SUFFIX);
		const repo = file.slice(0, -(merge ? MERGE_SUFFIX : '.json').length);
		const [source, org] = rel.split('/').slice(1);
		const key = `${source}/${org}/${repo}`;
		if (![source, org, repo].every((s) => s !== undefined && STEM.test(s))) {
			this.texts.set(rel, '');
			this.err(rel, 'schema', `"${key}" is not a valid project path (letters, digits, '.', '_' and '-' only)`);
			return undefined;
		}
		return { rel, key, merge };
	}

	/** A project file's config; a bad file keeps the previous project (without its merge, which comes from its own file). */
	private projectOf(rel: string, key: string): ProjectConfig | undefined {
		const r = this.parse(rel, 'projects');
		if (r !== undefined && r !== NO_FILE) return { key, ...(r.value as Omit<ProjectConfig, 'key'>) };
		const old = this.prev?.projects.get(key);
		if (old === undefined) return undefined;
		const { merge: _merge, ...rest } = old;
		return rest;
	}

	private mergeOf(rel: string): { rel: string; value?: MergeConfig } {
		const r = this.parse(rel, 'merge');
		return r !== undefined && r !== NO_FILE ? { rel, value: r.value as MergeConfig } : { rel };
	}

	/** Attach each merge file to its project (G18); one with no project file is a ref error; a bad one keeps the last good merge. */
	private attachMerges(
		projects: Map<string, ProjectConfig>, merges: Map<string, { rel: string; value?: MergeConfig }>, projectFiles: Set<string>,
	): Map<string, Project> {
		const out = new Map<string, Project>(projects);
		for (const [key, m] of merges) {
			if (!projectFiles.has(key)) {
				this.err(m.rel, 'ref', `merge file has no project file projects/${key}.json`);
				continue;
			}
			const p = out.get(key);
			const merge = m.value ?? this.prev?.projects.get(key)?.merge;
			if (p !== undefined && merge !== undefined) out.set(key, { ...p, merge });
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
