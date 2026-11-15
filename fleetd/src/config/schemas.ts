// Config schemas (STEP-1-PLAN.md §2.2; TemplateDef/NodeDef from §2.4; DESIGN §12).
// Mirrors the interfaces in types.ts. Strict at every depth (G3); pinned defaults and the
// values no doc gives are §7 G31.

import { z } from 'zod';
import type {
	AccountConfig, AgentType, Backend, EndpointsConfig, EsaProfile, LoopsConfig, MergeConfig,
	PolicyConfig, ProjectConfig, TemplateDef,
} from './types.ts';
import { THINKING_LEVELS } from './types.ts';
import { homePlaceRefusal } from './home-places.ts';
import { FLEET_TOOLS, GIT_TOOLS } from '../policy/classify.ts';

const nonEmpty = z.string().min(1);
const posInt = z.number().int().positive();
const nonNegInt = z.number().int().nonnegative();
const posNum = z.number().positive();

// ---- accounts (§12, §3 Accounts) ----

export const AccountSchema = z.strictObject({
	names: z.array(nonEmpty).min(1),
	wait_class: z.enum(['patient', 'urgent']),
	engineer: z.literal(true).optional(),
	unix_user: nonEmpty.optional(),
	google_sub: nonEmpty.optional(),
	anthropic: z.strictObject({
		rate: z.strictObject({ rpm: nonNegInt.optional(), tpm: nonNegInt.optional() }),
		budget: z.strictObject({
			windows: z.array(z.strictObject({ span_s: posInt, weighted_tokens: nonNegInt })).min(1),
			usd_per_day: z.number().nonnegative().optional(),
		}),
		pacing: z.strictObject({ base_ms: nonNegInt, max_ms: posInt }),
	}),
});

// ---- endpoints (§12, §5 Per-model limits) ----

const LocalModelSchema = z.strictObject({
	max_parallel: posInt.optional(),
	max_total: posInt.optional(),
	speed_class: nonEmpty.optional(),
	quality_class: nonEmpty.optional(),
	vision: z.strictObject({ min_px: posInt }).optional(),
});

export const EndpointsSchema = z.strictObject({
	'llama-router': z.strictObject({
		backend: z.literal('esa'),
		base_url: z.url(),
		models: z.record(z.string(), LocalModelSchema),
		monitor: z.strictObject({
			router_poll_ms: posInt.optional(),
			status_poll_ms: posInt.optional(),
			down_after: posInt.optional(),
		}).optional(),
	}),
	anthropic: z.strictObject({
		backend: z.literal('claude'),
		auth: z.literal('oauth-token'),
		models: z.record(z.string(), z.strictObject({ token_weight: z.number().positive() })),
	}),
});

// ---- agents (§12, §6) ----

// home_binds paths: relative to home, or ~/...; never absolute, never escaping, never the whole home
// (DESIGN §6: the sandbox's $HOME is a tmpfs of only the declared toolchain dirs) (G31).
const homeBindPath = nonEmpty.refine(
	(p) => {
		if (p === '~' || p.startsWith('/')) return false;
		const rel = p.startsWith('~/') ? p.slice(2) : p;
		const segs = rel.split('/').filter((seg) => seg !== '' && seg !== '.');
		return segs.length > 0 && !segs.some((seg) => seg === '..');
	},
	{ message: 'path must be relative to home or ~/..., never absolute, escaping, or the whole home' },
);

/** A file's retired keys, read as nothing, so a deployed file that still holds one loads. */
const dropRetired = (keys: readonly string[]) => (v: unknown): unknown => {
	if (v === null || typeof v !== 'object' || Array.isArray(v)) return v;
	const o: Record<string, unknown> = { ...(v as Record<string, unknown>) };
	for (const k of keys) delete o[k];
	return o;
};

/** Keys a deployed agents/*.json may still hold, read as nothing: `mcp` (removed 2026-11-15, owner: no MCP servers for agent types)
 * and `scope` (removed 2026-11-15, owner: nothing read it). */
const RETIRED_AGENT_KEYS = ['mcp', 'scope'];

export const AgentTypeSchema = z.preprocess(dropRetired(RETIRED_AGENT_KEYS), z.strictObject({
	name: nonEmpty,
	model: nonEmpty.optional(),
	profile: nonEmpty.optional(),
	system_prompt_file: nonEmpty,
	tools: z.array(nonEmpty),
	// D-P19(1): required, no default: true would silently break a writable local type, false make a Claude type writable.
	read_only: z.boolean(),
	bash_prefixes: z.array(nonEmpty).optional(),
	diagnostics: z.literal(true).optional(),
	// network: false is the same as absent and is dropped (G31); only true is rejected (§15 D-P1).
	network: z.boolean().transform((v) => (v ? true : undefined)).optional(),
	home_binds: z.array(z.strictObject({ path: homeBindPath, writable: z.boolean().optional() }).superRefine((b, ctx) => {
		// G544, G567, G568: by name here; the realpath is checked where the bind is made (tools.ts, esa/backend.ts, bwrap.ts).
		const place = homePlaceRefusal(b.path.startsWith('~/') ? b.path.slice(2) : b.path, { writable: b.writable === true });
		if (place !== undefined) ctx.addIssue({ code: 'custom', path: ['path'], message: `home bind ${b.path} would expose ${place}` });
	})).optional(),
	skills: z.array(nonEmpty),
	effort: nonEmpty.optional(),
	git: z.literal(true).optional(),
	active_ms: posInt.optional(),
	max_questions: posInt.optional(),
	max_turns: posInt.optional(),   // G441; no default (D-P19(4)); ESA has no turn limit yet, so a profile type's is not enforced
	local_equivalent: z.union([nonEmpty, z.array(nonEmpty).min(1)]).optional(),   // a list: G25
	grey: z.array(nonEmpty).optional(),
}).superRefine((a, ctx) => {
	if (a.network === true)
		ctx.addIssue({ code: 'custom', message: 'network: true is not allowed: networked types wait on D-P1' });
	const hasModel = a.model !== undefined;
	const hasProfile = a.profile !== undefined;
	if (hasModel === hasProfile)
		ctx.addIssue({ code: 'custom', message: 'exactly one of model and profile is required' });
	// 7g: an Anthropic agent's line binds only fleetd's own paths; a home_binds there would never be read.
	// D-P19(1): writable Anthropic types need a writable worktree bind, the write freeze, resync and snapshots.
	if (hasModel && a.read_only === false)
		ctx.addIssue({ code: 'custom', path: ['read_only'], message: 'read_only: false is not allowed on a claude-backed type (model): writable Anthropic types are not built yet' });
	// D-P19(2): the fleet tools are listed in `tools` by bare name.
	const unknown = a.tools.filter((t) => t.startsWith('fleet_') && !FLEET_TOOLS.has(t));
	if (unknown.length > 0)
		ctx.addIssue({ code: 'custom', path: ['tools'], message: `${unknown.join(', ')}: not a fleet tool (${[...FLEET_TOOLS].join(', ')})` });
	// Every role is offered fleet_handoff or fleet_escalate (classify.ts roleRefusal); the haiku type runs only fleetd's
	// Haiku calls (anthropic/haiku.ts HAIKU_TYPE; templates/validate.ts refuses a node by haiku), never a task.
	if (a.name !== 'haiku' && !a.tools.includes('fleet_handoff') && !a.tools.includes('fleet_escalate'))
		ctx.addIssue({ code: 'custom', path: ['tools'], message: 'tools must list fleet_handoff or fleet_escalate: one of them ends a task in every role, or a task of this type can never end' });
	// The engine's own names are never listed: the mod's prefix is fleetd's to add, and pi's ask is fleet_ask.
	const engineNames = a.tools.filter((t) => t.startsWith('mcp__fleet__') || t === 'ask_parent');
	if (engineNames.length > 0)
		ctx.addIssue({ code: 'custom', path: ['tools'], message: `${engineNames.join(', ')}: list the fleet tools by bare name (fleet_ask for ESA's ask_parent)` });
	const git = a.tools.filter((t) => GIT_TOOLS.has(t));
	if (hasProfile && git.length > 0)
		ctx.addIssue({ code: 'custom', path: ['tools'], message: `${git.join(', ')}: the git tools are for claude-backed types only: ESA offers no caller-defined tool that does not end the job` });
	if (hasModel && git.length > 0 && a.git !== true)
		ctx.addIssue({ code: 'custom', path: ['git'], message: `${git.join(', ')} need git: true (the git tools run on the GIT_DIR it sets)` });
	if (hasModel && a.home_binds !== undefined)
		ctx.addIssue({ code: 'custom', message: 'home_binds is for ESA types only: a claude-backed type (model) never reads it' });
}).transform((a) => ({ ...a, backend: (a.model !== undefined ? 'claude' : 'esa') as Backend })));

// ---- policy (§12, §4 Escalation, §5, §4a; G6, G30) ----

// §4 Bootstrap "Executable config"; a trailing / is a directory (G16); husky's files are `.husky/`.
const EXECUTABLE_CONFIG_DEFAULT = [
	'.claude/', '.mcp.json', 'CLAUDE.md', '.envrc', '.vscode/', '.cargo/config.toml', '.npmrc',
	'uv.toml', 'pnpm-workspace.yaml', '.esa/config.json', '.github/workflows/', '.husky/',
];

/** Keys a deployed policy.json may still hold, read as nothing (4b: asks raise their issue at once; D-P19(4)). */
const RETIRED_POLICY_KEYS = ['ask_issue_after_ms', 'anthropic_max_turns'];   // the latter: D-P19(4), no default turn limit

export const PolicySchema = z.preprocess(dropRetired(RETIRED_POLICY_KEYS), z.strictObject({
	attachment_expiry_polls: posInt.prefault(3),
	poll_interval_ms: posInt.prefault(5000),
	stop_ignored_denies: posInt.prefault(3),
	defaults: z.strictObject({
		max_attempts: posInt.prefault(2),
		rounds: z.strictObject({ test: posInt.prefault(3), review: posInt.prefault(3), qa: posInt.prefault(2) }).prefault({}),
		active_ms: posInt.prefault(45 * 60_000),
		priority: z.number().int().prefault(0),
	}).prefault({}),
	retention_days: posInt.prefault(30),
	stale_days: posInt.prefault(14),
	evidence_grace_days: posInt.prefault(7),
	haiku: z.strictObject({
		input_tokens: posInt.prefault(8000),
		digest_quiet_ms: posInt.prefault(5000),   // G487, G508
		digest_max_wait_ms: posInt.prefault(60_000),
	}).refine((h) => h.digest_quiet_ms >= 1000 && h.digest_max_wait_ms > h.digest_quiet_ms, {
		message: 'haiku: digest_quiet_ms must be at least 1000 (the digester ticks every 1 s) and digest_max_wait_ms above it',
	}).prefault({}),
	citation_header_words: posInt.prefault(40),
	max_cards: posInt.prefault(20),   // G475, G508
	swap_quantum_ms: posInt.prefault(10 * 60_000),
	yield_min_hold_ms: posInt.prefault(120_000),
	wait_classes: z.strictObject({
		urgent: z.strictObject({ max_wait_ms: posInt.prefault(5 * 60_000) }).prefault({}),
		patient: z.strictObject({ max_wait_ms: posInt.prefault(30 * 60_000) }).prefault({}),
	}).prefault({}),
	parcel_caps: z.strictObject({
		total_bytes: posInt.prefault(100 * 1024 * 1024),
		file_bytes: posInt.prefault(50 * 1024 * 1024),
		items: posInt.prefault(100),
	}).prefault({}),
	token_expiry_warn_days: posInt.prefault(30),
	min_release_age_days: posInt.prefault(7),
	executable_config: z.array(nonEmpty).prefault(EXECUTABLE_CONFIG_DEFAULT),
	// ESA relay thresholds (DESIGN §2a); handoff_deadline_s and summarize_timeout_s stay ESA's.
	relay: z.strictObject({ reserve_tokens: posInt.optional(), handoff_words: posInt.optional() }).optional(),
	// G438: the Anthropic levers; each key defaults on its own, and the order is checked after the defaults.
	anthropic_levers: z.strictObject({
		slow: posNum.prefault(0.8),
		steer: posNum.prefault(0.9),
		cap: posNum.prefault(1.0),
	}).refine((l) => l.slow <= l.steer && l.steer <= l.cap, { message: 'the levers must be ordered: slow <= steer <= cap' })
		.prefault({}),
	stop_turn_grace_ms: posInt.prefault(30_000),   // G444
	handoff_deadline_ms: posInt.prefault(120_000),   // G444
}));

// ---- loops (§4 Loop detection) ----

export const LoopsSchema = z.strictObject({
	seq_max_len: posInt.prefault(4),
	seq_repeats: posInt.prefault(3),
	error_streak: posInt.prefault(4),
	no_progress_ms: posInt.prefault(10 * 60_000),
	ngram: z.strictObject({
		min_output_tokens: posInt.prefault(16000),
		n: posInt.prefault(8),
		window: posInt.prefault(2000),
		threshold: z.number().gt(0).lte(1).prefault(0.5),
	}).prefault({}),
});

// ---- merge (§12, §4 Merge, §4 Bootstrap; G18) ----

/** Keys a deployed merge.json may still hold, read as nothing: `remote` (removed 2026-11-15, owner: landing uses the project's `forge_remote`). */
const RETIRED_MERGE_KEYS = ['remote'];

export const MergeSchema = z.preprocess(dropRetired(RETIRED_MERGE_KEYS), z.strictObject({
	target: nonEmpty,
	unit_test: nonEmpty,
	ecosystems: z.array(nonEmpty),
	inputs: z.array(nonEmpty),
	build_scripts: z.array(nonEmpty),
	network_exceptions: z.array(z.strictObject({ package: nonEmpty, hosts: z.array(nonEmpty) })),
	land: z.enum(['pr', 'build']),
	build: nonEmpty.optional(),
	ci_checks: z.array(nonEmpty).optional(),
	approval: z.enum(['standing', 'report']),
	// D-P7 (owner, 2026-11-15): `notice` lets a drafted spec go on to cards with a notice instead of waiting for the person.
	spec_approval: z.enum(['user', 'notice']).optional(),
	// D-P10: the Gradle root (the dir with settings.gradle*, repo-relative) and the tasks the bootstrap warms.
	gradle: z.strictObject({ root: nonEmpty.refine((r) => !r.startsWith('/') && !r.split('/').includes('..'), 'gradle.root must be inside the repo').prefault('.'), tasks: z.array(nonEmpty).min(1).prefault(['assembleDebug']) }).optional(),
	// D-P10: repo-relative files (globs) a green land build copies into the land task's artifacts.
	outputs: z.array(nonEmpty).optional(),
	// D-P15: script:deploy runs `build` offline, then `command` on the net line with only `hosts` reachable, `env`
	// and CLOUDFLARE_API_TOKEN (the project's account's accounts/<a>.cloudflare) set.
	deploy: z.strictObject({ command: nonEmpty, hosts: z.array(nonEmpty).min(1), env: z.record(z.string().regex(/^[A-Z_][A-Z0-9_]*$/), z.string()).optional() }).optional(),
}).superRefine((m, ctx) => {
	if (m.land === 'build' && m.build === undefined)
		ctx.addIssue({ code: 'custom', path: ['build'], message: 'build is required when land is build' });
}));

// ---- esa-profiles (§12; ESA validateProfiles) ----

const EsaProfileSchema = z.strictObject({
	model: nonEmpty,
	kinds: z.array(z.enum(['code', 'research'])).min(1).optional(),
	thinking: z.enum(THINKING_LEVELS).optional(),
	// sampling may not set model, messages or stream (same rule as ESA's validateProfiles).
	sampling: z.record(z.string().refine((k) => k !== 'model' && k !== 'messages' && k !== 'stream',
		{ message: 'sampling may not set model, messages or stream' }), z.unknown()).optional(),
	description: nonEmpty.optional(),
});

export const EsaProfilesSchema = z.record(
	z.string().regex(/^[A-Za-z0-9._-]+$/),
	EsaProfileSchema,
);

// ---- projects (§12, §2b) ----

export const ProjectSchema = z.strictObject({
	account: nonEmpty,
	forge_remote: nonEmpty.optional(),
	// Absolute: `fleet project add` stores the checkout's realpath (G33), so cwd → project is lexical.
	checkout: nonEmpty.refine((p) => p.startsWith('/'), 'checkout must be an absolute path').optional(),
});

// ---- templates, shape only (§2.4 TemplateDef/NodeDef; semantics are 4a's validateTemplate) ----

const NodeDefSchema = z.strictObject({
	id: nonEmpty,
	function: z.enum(['produce', 'check', 'revise', 'act', 'spawn', 'join']),
	by: nonEmpty.optional(),
	in: z.array(nonEmpty).optional(),
	out: z.array(nonEmpty).optional(),
	commit: z.literal(true).optional(),
	send_back: z.array(nonEmpty).optional(),
	rounds: z.enum(['test', 'review', 'qa']).optional(),
	returns_to: nonEmpty.optional(),
	on_conflict: nonEmpty.optional(),
	spawn: z.strictObject({ template: nonEmpty, over: nonEmpty }).optional(),
	join: nonEmpty.optional(),
	approval: z.enum(['merge', 'spec']).optional(),
	ask_rung: z.enum(['judge', 'fable']).optional(),
});

export const TemplateSchema = z.strictObject({
	name: nonEmpty,
	input: nonEmpty,
	workspace: z.literal('git'),
	parent: z.strictObject({ template: nonEmpty, spawn_node: nonEmpty }).optional(),
	rounds: z.partialRecord(z.enum(['test', 'review', 'qa']), posInt).optional(),
	nodes: z.array(NodeDefSchema).min(1),
});

// ---- file kinds and parseFile ----

export const FILE_KINDS = ['accounts', 'agents', 'endpoints', 'esa-profiles', 'loops', 'merge', 'policy', 'projects', 'templates'] as const;
export type FileKind = (typeof FILE_KINDS)[number];

const SCHEMAS: Record<FileKind, z.ZodType> = {
	accounts: AccountSchema,
	agents: AgentTypeSchema,
	endpoints: EndpointsSchema,
	'esa-profiles': EsaProfilesSchema,
	loops: LoopsSchema,
	merge: MergeSchema,
	policy: PolicySchema,
	projects: ProjectSchema,
	templates: TemplateSchema,
};

/** Parse a config file's raw contents: JSON text, then the kind's schema. Never throws. */
export function parseFile(kind: FileKind, text: string): { ok: true; value: unknown } | { ok: false; message: string } {
	let doc: unknown;
	try {
		doc = JSON.parse(text);
	} catch (e) {
		return { ok: false, message: `invalid JSON: ${e instanceof Error ? e.message : String(e)}` };
	}
	try {
		const r = SCHEMAS[kind].safeParse(doc);
		return r.success ? { ok: true, value: r.data } : { ok: false, message: z.prettifyError(r.error) };
	} catch (e) {
		return { ok: false, message: `schema error: ${e instanceof Error ? e.message : String(e)}` };
	}
}

// ---- type-level checks: each schema's output and its interface are mutually assignable ----

// Exact equality, so an optional field present on one side only is caught too. Flat flattens an
// intersection (AgentType & { backend }), which the equality trick would otherwise tell apart.
type Flat<T> = { [K in keyof T]: T[K] };
type Drift<A, B> = (<T>() => T extends Flat<A> ? 1 : 2) extends (<T>() => T extends Flat<B> ? 1 : 2) ? true : never;

const _account: Drift<z.infer<typeof AccountSchema>, Omit<AccountConfig, 'name'>> = true;
const _endpoints: Drift<z.infer<typeof EndpointsSchema>, EndpointsConfig> = true;
const _agent: Drift<z.infer<typeof AgentTypeSchema>, AgentType & { backend: Backend }> = true;
const _policy: Drift<z.infer<typeof PolicySchema>, PolicyConfig> = true;
const _loops: Drift<z.infer<typeof LoopsSchema>, LoopsConfig> = true;
const _merge: Drift<z.infer<typeof MergeSchema>, MergeConfig> = true;
const _profiles: Drift<z.infer<typeof EsaProfilesSchema>, Record<string, EsaProfile>> = true;
const _project: Drift<z.infer<typeof ProjectSchema>, Omit<ProjectConfig, 'key'>> = true;
const _template: Drift<z.infer<typeof TemplateSchema>, TemplateDef> = true;
void [_account, _endpoints, _agent, _policy, _loops, _merge, _profiles, _project, _template];
