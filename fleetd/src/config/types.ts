// Config types (STEP-1-PLAN.md §2.2; TemplateDef/NodeDef from §2.4; DESIGN §12).
// The zod schemas in schemas.ts mirror these; loadConfig is item 2b's and lives in load.ts.

import type { AccountName, Fn, ProjectKey, RoundName, WaitClass } from '../domain.ts';

export interface AccountConfig {
	name: string; /* file stem */
	names: string[];
	wait_class: WaitClass;
	engineer?: true;
	unix_user?: string;
	google_sub?: string;   /* the OAuth subject of the person's Google sign-in (DESIGN §12, D-P8) */
	anthropic: {
		rate: { rpm?: number; tpm?: number };
		budget: { windows: { span_s: number; weighted_tokens: number }[]; usd_per_day?: number };
		pacing: { base_ms: number; max_ms: number };
	};
}

export interface ResolvedAccount extends AccountConfig { uid?: number }   // uid resolved from unix_user (G8)

export interface LocalModelConfig {
	max_parallel?: number;
	max_total?: number;
	speed_class?: string;
	quality_class?: string;
	vision?: { min_px: number };
}

export interface EndpointsConfig {
	'llama-router': {
		backend: 'esa';
		base_url: string;
		models: Record<string, LocalModelConfig>;
		monitor?: { router_poll_ms?: number; status_poll_ms?: number; down_after?: number };   // monitor: G23
	};
	anthropic: { backend: 'claude'; auth: 'oauth-token'; models: Record<string, { token_weight: number }> };
}

export interface AgentType {
	name: string;
	model?: string;
	profile?: string;
	system_prompt_file: string;
	tools: string[];
	/** D-P19(1): the policy's read-only (writes only inside its own artifact dir, never asks); required, no default. */
	read_only: boolean;
	bash_prefixes?: string[];
	diagnostics?: true;
	network?: true;
	home_binds?: { path: string; writable?: boolean }[];
	skills: string[];
	effort?: string;
	git?: true;
	active_ms?: number;
	max_questions?: number;
	max_turns?: number; /* G441; absent: no turn limit (D-P19(4)) */
	local_equivalent?: string | string[]; /* a list is G25's future form (chooseType picks) */
	grey?: string[]; /* G12 */
}

export type Backend = 'claude' | 'esa';   // derived: model → claude, profile → esa; exactly one of them

export interface LoopsConfig {
	seq_max_len: number; /* k=4 */
	seq_repeats: number; /* r=3 */
	error_streak: number; /* 4 */
	no_progress_ms: number; /* 10 min */
	ngram: { min_output_tokens: number; /* 16000 */ n: number; window: number; threshold: number };
}

export interface PolicyConfig {
	attachment_expiry_polls: number;
	poll_interval_ms: number; /* G6 */
	stop_ignored_denies: number;
	defaults: { max_attempts: number; /* 2 */ rounds: Record<RoundName, number>; /* 3,3,2 */ active_ms: number; /* 45 min */ priority: number; /* 0 */ };
	retention_days: number;
	stale_days: number;
	evidence_grace_days: number; /* 7; §4 Cleanup Evidence: read by nothing until the harness review */
	haiku: { input_tokens: number; /* 8000 */ digest_quiet_ms: number; /* 5000: G487 */ digest_max_wait_ms: number; /* 60000 */ };
	citation_header_words: number; /* 40 */
	max_cards: number; /* 20: G475, G508; a longer cards[] list is denied at the handoff */
	swap_quantum_ms: number; /* 10 min */
	yield_min_hold_ms: number; /* 120 s */
	wait_classes: Record<WaitClass, { max_wait_ms: number }>; /* urgent 5 min, patient 30 min */
	parcel_caps: { total_bytes: number; file_bytes: number; items: number };
	token_expiry_warn_days: number;
	min_release_age_days: number;
	executable_config: string[];
	relay?: { reserve_tokens?: number; handoff_words?: number }; /* ESA relay thresholds (DESIGN §2a); the rest stays ESA's */
	anthropic_levers: AnthropicLevers; /* G438: 0.8 / 0.9 / 1.0, slow <= steer <= cap */
	stop_turn_grace_ms: number; /* G444: 30 s */
	handoff_deadline_ms: number; /* G444: 120 s */
}

/** The Anthropic lever thresholds as fractions of a budget window (G438; anthropic/usage.ts). */
export interface AnthropicLevers { slow: number; steer: number; cap: number }

export interface ProjectConfig {
	key: ProjectKey; /* from the path */
	account: AccountName;
	forge_remote?: string;
	checkout?: string;
}

export interface MergeConfig {
	target: string;
	unit_test: string;
	ecosystems: string[];
	inputs: string[];
	build_scripts: string[];
	network_exceptions: { package: string; hosts: string[] }[];
	land: 'pr' | 'build';
	build?: string;
	ci_checks?: string[];
	approval: 'standing' | 'report';
	/** D-P7 (owner, 2026-11-15): the drafted spec waits for the person (`user`, the default) or goes on with a notice. */
	spec_approval?: 'user' | 'notice';
	gradle?: { root: string; tasks: string[] };
	outputs?: string[];
	deploy?: { command: string; hosts: string[]; env?: Record<string, string> };
}

/** ESA's thinking levels (its profile validation accepts exactly these). */
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ThinkingLevel = typeof THINKING_LEVELS[number];

export interface EsaProfile {
	model: string;
	kinds?: ('code' | 'research')[];
	thinking?: ThinkingLevel;
	sampling?: Record<string, unknown>;
	description?: string;
}

export interface FleetConfig {
	accounts: Map<AccountName, ResolvedAccount>;
	endpoints: EndpointsConfig;
	agents: Map<string, AgentType & { backend: Backend }>;
	templates: Map<string, TemplateDef>;
	loops: LoopsConfig;
	policy: PolicyConfig;
	projects: Map<ProjectKey, ProjectConfig & { merge?: MergeConfig }>;
	esaProfiles: Record<string, EsaProfile>;
	skills: Map<string, string>; /* name → path */
	errors: ConfigError[];
}

export interface ConfigError { file: string; message: string; kind: 'parse' | 'schema' | 'ref' | 'rejected' | 'io' }

export interface ConfigSource { /* config/watch.ts */
	current(): FleetConfig; /* last good snapshot (G3) */
	on(ev: 'change', fn: (cfg: FleetConfig, changedFiles: string[]) => void): void;
	close(): void;
}

export interface UserResolver { uidOf(user: string): number | undefined }   // getent passwd (G8); fake in tests

export interface TemplateDef {
	name: string;
	input: string; /* artifact name */
	workspace: 'git';
	parent?: { template: string; spawn_node: string }; /* implicit parent for a direct assignment (G5) */
	rounds?: Partial<Record<RoundName, number>>; /* overrides policy.json defaults */
	nodes: NodeDef[];
}

export interface NodeDef {
	id: string;
	function: Fn;
	by?: string; /* agent type | 'judge' | 'script:<n>' | 'user' | 'external:<n>' */
	in?: string[];
	out?: string[];
	commit?: true;
	send_back?: string[];
	rounds?: RoundName;
	returns_to?: string;
	on_conflict?: string;
	spawn?: { template: string; over: string }; /* a list artifact, e.g. 'cards[]' */
	join?: string; /* the spawn node id */
	approval?: 'merge' | 'spec'; /* G15; 'spec': the spec approval merge.json `spec_approval` may turn into a notice (D-P7) */
	ask_rung?: 'judge' | 'fable'; /* D-P7: the rung this node's questions enter at (default the judge) */
}
