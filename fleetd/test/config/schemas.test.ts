// Sub-item 2a: config schemas (STEP-1-PLAN §2.2, §3 Item 2; DESIGN §12).
//
// Contract this file relies on, from ../../src/config/schemas.ts:
//   AccountSchema      accounts/<name>.json body. No `name` key: the file stem is the name (2b adds it),
//                      so the output is Omit<AccountConfig, 'name'>.
//   EndpointsSchema    endpoints.json → EndpointsConfig.
//   AgentTypeSchema    agents/<type>.json body, `name` included (§12) → AgentType & { backend: Backend };
//                      backend is derived (model → 'claude', profile → 'esa') and is not a file key.
//   PolicySchema       policy.json → PolicyConfig; every field defaults independently, at any depth.
//   LoopsSchema        loops.json → LoopsConfig; every field defaults independently, at any depth.
//   MergeSchema        projects/<source>/<org>/<repo>.merge.json (G18) → MergeConfig.
//   EsaProfilesSchema  esa-profiles.json → Record<string, EsaProfile>.
//   ProjectSchema      projects/<source>/<org>/<repo>.json body. No `key`: the path gives it → Omit<ProjectConfig, 'key'>.
//   TemplateSchema     templates/<name>.json, shape only (§2.4 TemplateDef/NodeDef); the semantic rules are 4a's validateTemplate.
//   FILE_KINDS         the kinds below, as a readonly array; FileKind its union.
//   parseFile(kind, text)  text is the file's raw contents; returns { ok: true, value } or { ok: false, message },
//                      never throws; a JSON syntax error and a schema error are both { ok: false }; a schema
//                      message names the offending key or path.
// Every object is strict at every depth: an unknown key is an error (G3).
// Values and rules no doc gives (pinned defaults, prompts/ location, network: false, non-empty names and
// budget.windows) are STEP-1-PLAN §7 G31.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import {
  AccountSchema, EndpointsSchema, AgentTypeSchema, PolicySchema, LoopsSchema, MergeSchema,
  EsaProfilesSchema, ProjectSchema, TemplateSchema, FILE_KINDS, parseFile, type FileKind,
} from '../../src/config/schemas.ts';
import type {
  AccountConfig, AgentType, Backend, EndpointsConfig, EsaProfile, LoopsConfig, MergeConfig,
  PolicyConfig, ProjectConfig,
} from '../../src/config/types.ts';

const BASIC = join(import.meta.dirname, '..', 'fixtures', 'config', 'basic');

type Json = any; // fixtures are mutated freely below
function fixture(rel: string): Json {
  return JSON.parse(readFileSync(join(BASIC, rel), 'utf8'));
}

type SafeParse = { safeParse(v: unknown): { success: true; data: unknown } | { success: false; error: { message: string } } };

function accepts(schema: SafeParse, v: unknown): Json {
  const r = schema.safeParse(v);
  assert.ok(r.success, r.success ? '' : `expected accept, got: ${r.error.message}`);
  return r.data;
}

function rejects(schema: SafeParse, v: unknown): void {
  const r = schema.safeParse(v);
  assert.equal(r.success, false, `expected reject: ${JSON.stringify(v)}`);
}

/** Rejection through parseFile, whose message must match `re`. */
function rejectsFile(kind: FileKind, v: unknown, re: RegExp): void {
  const r = parseFile(kind, JSON.stringify(v));
  assert.equal(r.ok, false, `expected reject: ${JSON.stringify(v)}`);
  if (!r.ok) assert.match(r.message, re);
}

/** A copy of `base` with `mutate` applied. */
function variant(base: Json, mutate: (v: Json) => void): Json {
  const v = structuredClone(base);
  mutate(v);
  return v;
}

const MIN = 60_000;

// policy.json with nothing given (DESIGN §4 Escalation, §5, §12, §4a; G6, G30). Values the docs do not
// give are G31's: stop_ignored_denies 3, retention_days 30, stale_days 14 (ask_issue_after_ms is retired, 4b),
// evidence_grace_days 7 (10b; §4 Cleanup "Evidence"; read by nothing until the harness review),
// parcel_caps 100 MiB / 50 MiB / 100 items, token_expiry_warn_days 30, min_release_age_days 7.
const EXECUTABLE_CONFIG_DEFAULT = [
  '.claude/', '.mcp.json', 'CLAUDE.md', '.envrc', '.vscode/', '.cargo/config.toml', '.npmrc',
  'uv.toml', 'pnpm-workspace.yaml', '.esa/config.json', '.github/workflows/', '.husky/',
]; // §4 Bootstrap "Executable config"; a trailing / is a directory (G16); husky's files are `.husky/`
// Item 4's keys (4f; G438, G441, G444), pinned in anthropic-keys.test.ts; the basic fixture omits them.
function ITEM4_POLICY_DEFAULTS() {
  return { anthropic_levers: { slow: 0.8, steer: 0.9, cap: 1.0 }, stop_turn_grace_ms: 30_000, handoff_deadline_ms: 120_000 };
}
const POLICY_DEFAULTS: PolicyConfig = {
  attachment_expiry_polls: 3,
  poll_interval_ms: 5000,
  stop_ignored_denies: 3,
  defaults: { max_attempts: 2, rounds: { test: 3, review: 3, qa: 2 }, active_ms: 45 * MIN, priority: 0 },
  retention_days: 30,
  stale_days: 14,
  evidence_grace_days: 7,
  haiku: { input_tokens: 8000, digest_quiet_ms: 5000, digest_max_wait_ms: 60_000 },   // 3j
  citation_header_words: 40,
  max_cards: 20,   // 3c
  swap_quantum_ms: 10 * MIN,
  yield_min_hold_ms: 120_000,
  wait_classes: { urgent: { max_wait_ms: 5 * MIN }, patient: { max_wait_ms: 30 * MIN } },
  parcel_caps: { total_bytes: 100 * 1024 * 1024, file_bytes: 50 * 1024 * 1024, items: 100 },
  token_expiry_warn_days: 30,
  min_release_age_days: 7,
  executable_config: EXECUTABLE_CONFIG_DEFAULT,
  ...ITEM4_POLICY_DEFAULTS(),
};

// loops.json with nothing given (DESIGN §4 Loop detection: k 4, r 3, error streak 4, 10 min, 16k tokens).
// The n-gram n, window and threshold are not in the docs; G31: 8, 2000 tokens, 0.5.
const LOOPS_DEFAULTS: LoopsConfig = {
  seq_max_len: 4, seq_repeats: 3, error_streak: 4, no_progress_ms: 10 * MIN,
  ngram: { min_output_tokens: 16000, n: 8, window: 2000, threshold: 0.5 },
};

describe('accounts (§12, §3 Accounts)', () => {
  const owner = fixture('accounts/owner.json');
  const second = fixture('accounts/second.json');

  it('accepts both fixture accounts, typed as AccountConfig without the stem name', () => {
    const a: Omit<AccountConfig, 'name'> = AccountSchema.parse(owner);
    assert.equal(a.wait_class, 'patient');
    assert.equal(a.engineer, true);
    assert.deepEqual(a.names, ['Andrew', 'Andy']);
    const b = accepts(AccountSchema, second);
    assert.equal(b.wait_class, 'urgent');
  });

  it('unix_user, engineer, google_sub and usd_per_day are optional', () => {
    assert.equal('unix_user' in second, false);
    assert.equal('engineer' in second, false);
    const b = accepts(AccountSchema, second);
    assert.equal(b.unix_user, undefined);
    assert.equal(b.engineer, undefined);
    assert.equal(b.google_sub, undefined);
  });

  it('google_sub, when present, is a non-empty string (D-P8)', () => {
    accepts(AccountSchema, variant(owner, (v) => (v.google_sub = '104857600000000000001')));
    rejects(AccountSchema, variant(owner, (v) => (v.google_sub = '')));
    rejects(AccountSchema, variant(owner, (v) => (v.google_sub = 1)));
  });

  for (const key of ['config_dir', 'neutral_cwd', 'chat_model', 'issue_chats']) {
    it(`rejects the retired issue-chat key ${key}, naming it (D-P8)`, () =>
      rejectsFile('accounts', variant(owner, (v) => (v[key] = key === 'issue_chats' ? { max_open: 4, idle_s: 3600 } : 'x')), new RegExp(key)));
  }

  for (const key of ['names', 'wait_class', 'anthropic']) {
    it(`rejects a missing ${key}`, () => rejects(AccountSchema, variant(owner, (v) => delete v[key])));
  }

  it('rejects missing nested required fields', () => {
    rejects(AccountSchema, variant(owner, (v) => delete v.anthropic.rate));
    rejects(AccountSchema, variant(owner, (v) => delete v.anthropic.budget.windows));
    rejects(AccountSchema, variant(owner, (v) => delete v.anthropic.budget.windows[0].span_s));
    rejects(AccountSchema, variant(owner, (v) => delete v.anthropic.pacing));
    rejects(AccountSchema, variant(owner, (v) => delete v.anthropic.pacing.max_ms));
  });

  it('wait_class is patient or urgent', () => {
    accepts(AccountSchema, variant(owner, (v) => (v.wait_class = 'urgent')));
    rejects(AccountSchema, variant(owner, (v) => (v.wait_class = 'relaxed')));
    rejects(AccountSchema, variant(owner, (v) => (v.wait_class = 'Patient')));
  });

  it('names are non-empty strings in a list', () => {
    rejects(AccountSchema, variant(owner, (v) => (v.names = [''])));
    rejects(AccountSchema, variant(owner, (v) => (v.names = ['Andrew', 3])));
    rejects(AccountSchema, variant(owner, (v) => (v.names = 'Andrew')));
  });

  it('names is a non-empty list (G31)', () => {
    rejects(AccountSchema, variant(owner, (v) => (v.names = [])));
  });

  it('budget.windows is a non-empty list: every account has a usage cap (G31)', () => {
    rejects(AccountSchema, variant(owner, (v) => (v.anthropic.budget.windows = [])));
  });

  it('unix_user, when present, is a non-empty string', () => {
    rejects(AccountSchema, variant(owner, (v) => (v.unix_user = '')));
    rejects(AccountSchema, variant(owner, (v) => (v.unix_user = 1000)));
  });

  it('engineer is only ever true', () => {
    rejects(AccountSchema, variant(owner, (v) => (v.engineer = false)));
    rejects(AccountSchema, variant(owner, (v) => (v.engineer = 'yes')));
  });

  it('counts are non-negative integers', () => {
    rejects(AccountSchema, variant(owner, (v) => (v.anthropic.pacing.base_ms = -1)));
    rejects(AccountSchema, variant(owner, (v) => (v.anthropic.budget.windows[0].weighted_tokens = 1.5)));
  });

  it('rejects an unknown key, naming it (strict, G3)', () => {
    rejectsFile('accounts', variant(owner, (v) => (v.wiat_class = 'urgent')), /wiat_class/);
  });

  it('rejects an unknown nested key', () => {
    rejects(AccountSchema, variant(owner, (v) => (v.anthropic.pacing.extra = 1)));
  });

  it('rejects a name key: the file stem is the name', () => {
    rejects(AccountSchema, variant(owner, (v) => (v.name = 'owner')));
  });
});

describe('endpoints (§12, §5 Per-model limits)', () => {
  const ep = fixture('endpoints.json');

  it('accepts the fixture, typed as EndpointsConfig', () => {
    const e: EndpointsConfig = EndpointsSchema.parse(ep);
    assert.equal(e['llama-router'].backend, 'esa');
    assert.equal(e.anthropic.backend, 'claude');
    assert.equal(e['llama-router'].models['Qwen3.8-Flash-Next']?.max_parallel, 1);
  });

  it('backend must be esa for llama-router and claude for anthropic', () => {
    rejects(EndpointsSchema, variant(ep, (v) => (v['llama-router'].backend = 'claude')));
    rejects(EndpointsSchema, variant(ep, (v) => (v.anthropic.backend = 'esa')));
    rejects(EndpointsSchema, variant(ep, (v) => delete v['llama-router'].backend));
  });

  it('max_parallel is a positive integer when present', () => {
    for (const bad of [0, -1, 1.5, '2', null]) {
      rejects(EndpointsSchema, variant(ep, (v) => (v['llama-router'].models['Qwen3.8-Flash-Next'].max_parallel = bad)));
    }
    accepts(EndpointsSchema, variant(ep, (v) => (v['llama-router'].models['Qwen3.8-Flash-Next'].max_parallel = 3)));
    assert.equal('max_parallel' in ep['llama-router'].models['Qwen3.6-35B-A3B'], false); // absent is fine
  });

  it('vision.min_px is positive', () => {
    for (const bad of [0, -64, 'x']) {
      rejects(EndpointsSchema, variant(ep, (v) => (v['llama-router'].models['Qwen3.8-27B'].vision.min_px = bad)));
    }
    rejects(EndpointsSchema, variant(ep, (v) => (v['llama-router'].models['Qwen3.8-27B'].vision = {})));
  });

  it('token_weight is positive (fractions allowed)', () => {
    for (const bad of [0, -1, '5']) {
      rejects(EndpointsSchema, variant(ep, (v) => (v.anthropic.models.opus.token_weight = bad)));
    }
    rejects(EndpointsSchema, variant(ep, (v) => (v.anthropic.models.opus = {})));
    accepts(EndpointsSchema, variant(ep, (v) => (v.anthropic.models.haiku.token_weight = 0.05)));
  });

  it('anthropic auth is oauth-token', () => {
    rejects(EndpointsSchema, variant(ep, (v) => (v.anthropic.auth = 'api-key')));
  });

  it('base_url is a URL', () => {
    rejects(EndpointsSchema, variant(ep, (v) => (v['llama-router'].base_url = 'localhost 11434')));
    rejects(EndpointsSchema, variant(ep, (v) => delete v['llama-router'].base_url));
  });

  it('monitor is optional, each of its fields optional (G23)', () => {
    accepts(EndpointsSchema, variant(ep, (v) => delete v['llama-router'].monitor));
    accepts(EndpointsSchema, variant(ep, (v) => (v['llama-router'].monitor = { down_after: 3 })));
    rejects(EndpointsSchema, variant(ep, (v) => (v['llama-router'].monitor.down_after = 0)));
  });

  it('both endpoints are required, and no other', () => {
    rejects(EndpointsSchema, variant(ep, (v) => delete v.anthropic));
    rejects(EndpointsSchema, variant(ep, (v) => delete v['llama-router']));
    rejects(EndpointsSchema, variant(ep, (v) => (v.openai = { backend: 'esa' })));
  });

  it("rejects an unknown per-model key (the base design's quirks are now profiles)", () => {
    rejectsFile('endpoints', variant(ep, (v) => (v['llama-router'].models['Qwen3.8-27B'].quirks = {})), /quirks/);
    rejects(EndpointsSchema, variant(ep, (v) => (v.anthropic.models.opus.weight = 1)));
    rejects(EndpointsSchema, variant(ep, (v) => (v.anthropic.base_url = 'https://api.anthropic.com')));
  });
});

describe('agents (§12, §6)', () => {
  const judge = fixture('agents/judge.json');
  const reviewer = fixture('agents/reviewer.json');
  const implementer = fixture('agents/implementer.json');

  it('derives backend: model → claude, profile → esa', () => {
    const j: AgentType & { backend: Backend } = AgentTypeSchema.parse(judge);
    assert.equal(j.backend, 'claude');
    assert.equal(j.model, 'opus');
    const r = accepts(AgentTypeSchema, reviewer);
    assert.equal(r.backend, 'esa');
    assert.equal(r.profile, 'flash');
    assert.deepEqual(r.bash_prefixes, ['npm test', 'node --test']);
  });

  it('accepts a type using every optional field', () => {
    const i = accepts(AgentTypeSchema, variant(implementer, (v) => (v.local_equivalent = 'fixer')));
    assert.equal(i.diagnostics, true);
    assert.deepEqual(i.grey, ['Bash:npm publish', 'Bash:git push']);
    assert.equal(i.local_equivalent, 'fixer');
  });

  it('exactly one of model and profile', () => {
    rejects(AgentTypeSchema, variant(judge, (v) => (v.profile = 'flash')));
    rejects(AgentTypeSchema, variant(judge, (v) => delete v.model));
    rejects(AgentTypeSchema, variant(judge, (v) => (v.model = '')));
    rejects(AgentTypeSchema, variant(reviewer, (v) => (v.profile = '')));
  });

  it('backend is derived, not a file key', () => {
    rejects(AgentTypeSchema, variant(judge, (v) => (v.backend = 'claude')));
  });

  it('rejects network: true with the D-P1 reason (§6 Sandboxes, §15 D-P1)', () => {
    const v = variant(reviewer, (x) => (x.network = true));
    rejects(AgentTypeSchema, v);
    const r = parseFile('agents', JSON.stringify(v));
    assert.equal(r.ok, false);
    if (!r.ok) assert.ok(r.message.includes('networked types wait on D-P1'), r.message);
  });

  it('D-P19(1): read_only is required, with no default, and a missing one names the field', () => {
    for (const t of [judge, implementer]) {
      const r = parseFile('agents', JSON.stringify(variant(t, (v) => delete v.read_only)));
      assert.equal(r.ok, false);
      if (!r.ok) assert.match(r.message, /read_only/);
    }
    rejects(AgentTypeSchema, variant(judge, (v) => (v.read_only = 'yes')));
    assert.equal(accepts(AgentTypeSchema, variant(implementer, (v) => (v.read_only = true))).read_only, true);
    assert.equal(accepts(AgentTypeSchema, variant(implementer, (v) => (v.read_only = false))).read_only, false);
  });

  it('D-P19(1): a claude-backed type with read_only false is refused: writable Anthropic types are not built yet', () => {
    const r = parseFile('agents', JSON.stringify(variant(judge, (v) => (v.read_only = false))));
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.message, /writable Anthropic types are not built yet/);
  });

  const refusal = (v: unknown, re: RegExp): void => {
    const r = parseFile('agents', JSON.stringify(v));
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.message, re);
  };
  const noFleet = (t: string[]): string[] => t.filter((x) => !x.startsWith('fleet_'));

  it('D-P19(2): a type must list fleet_handoff or fleet_escalate (one ends a task in every role); haiku, which runs no task, is exempt', () => {
    refusal(variant(judge, (v) => (v.tools = noFleet(v.tools))), /fleet_handoff or fleet_escalate/);
    refusal(variant(implementer, (v) => (v.tools = [...noFleet(v.tools), 'fleet_ask'])), /fleet_handoff or fleet_escalate/);
    for (const only of ['fleet_verdict', 'fleet_answer'])   // offered on a check only, so a produce task could never end
      refusal(variant(implementer, (v) => (v.tools = [...noFleet(v.tools), only])), /fleet_handoff or fleet_escalate/);
    for (const end of ['fleet_handoff', 'fleet_escalate'])
      accepts(AgentTypeSchema, variant(implementer, (v) => (v.tools = [...noFleet(v.tools), end])));
    accepts(AgentTypeSchema, { name: 'haiku', model: 'haiku', system_prompt_file: 'prompts/haiku.md', tools: [], read_only: true, skills: [], scope: 'global' });
  });

  it('D-P19(2): the engine\'s own names (mcp__fleet__*, ask_parent) are refused in tools', () => {
    refusal(variant(judge, (v) => (v.tools = [...v.tools, 'mcp__fleet__fleet_verdict'])), /mcp__fleet__fleet_verdict: list the fleet tools by bare name/);
    refusal(variant(implementer, (v) => (v.tools = [...v.tools, 'ask_parent'])), /ask_parent: list the fleet tools by bare name/);
  });

  it('D-P19(2): the git tools are refused on a profile type, and on a claude type without git: true', () => {
    refusal(variant(implementer, (v) => (v.tools = [...v.tools, 'fleet_git_log'])), /claude-backed types only/);
    refusal(variant(judge, (v) => delete v.git), /need git: true/);
    accepts(AgentTypeSchema, variant(judge, (v) => (v.tools = v.tools.filter((x: string) => !x.startsWith('fleet_git_')))));   // git: true alone is allowed
  });

  it('D-P19(2): a fleet_* name that is not a fleet tool is refused, naming it', () => {
    refusal(variant(judge, (v) => (v.tools = [...v.tools, 'fleet_assign'])), /fleet_assign: not a fleet tool/);
  });

  it('network: false is the same as absent: only true is rejected (G31)', () => {
    const r = accepts(AgentTypeSchema, variant(reviewer, (x) => (x.network = false)));
    assert.equal(r.network, undefined); // dropped, so AgentType.network stays `true | undefined`
    rejects(AgentTypeSchema, variant(reviewer, (x) => (x.network = 'yes')));
  });

  it('bash_prefixes are non-empty strings', () => {
    rejects(AgentTypeSchema, variant(reviewer, (v) => (v.bash_prefixes = [''])));
    rejects(AgentTypeSchema, variant(reviewer, (v) => (v.bash_prefixes = ['npm test', 1])));
    rejects(AgentTypeSchema, variant(reviewer, (v) => (v.bash_prefixes = 'npm test')));
  });

  it('a retired mcp key (removed 2026-11-15) is read as nothing, whatever it holds', () => {
    for (const mcp of [[], ['github:create_issue'], 'junk']) {
      assert.equal('mcp' in accepts(AgentTypeSchema, variant(judge, (v) => (v.mcp = mcp))), false);
    }
  });

  it('a retired scope key (removed 2026-11-15) is read as nothing, and is no longer required', () => {
    for (const scope of ['project', 'global', 'junk']) assert.equal('scope' in accepts(AgentTypeSchema, variant(judge, (v) => (v.scope = scope))), false);
    accepts(AgentTypeSchema, variant(judge, (v) => delete v.scope));
  });

  it('home_binds paths are relative to home or ~/..., never absolute or escaping', () => {
    accepts(AgentTypeSchema, variant(implementer, (v) => (v.home_binds = [{ path: '.cache/uv', writable: true }, { path: '~/.rustup' }])));   // 7g G567: a writable ~/.rustup is refused (hardening.test.ts)
    for (const bad of ['/home/afward/.ssh', '/etc', '../other', '~/../other', 'a/../../b', '', '~',
      '~/', '.', './', '~/.', '~//', './.']) {
      rejects(AgentTypeSchema, variant(implementer, (v) => (v.home_binds = [{ path: bad }])));
    }
    rejects(AgentTypeSchema, variant(implementer, (v) => (v.home_binds = [{ path: '.cache', writable: 'yes' }])));
    rejects(AgentTypeSchema, variant(implementer, (v) => (v.home_binds = [{ path: '.cache', rw: true }])));
    rejects(AgentTypeSchema, variant(implementer, (v) => (v.home_binds = ['.cache'])));
  });

  it('grey entries are non-empty strings (G12)', () => {
    accepts(AgentTypeSchema, variant(implementer, (v) => (v.grey = ['Bash:git push', 'github:create_issue', 'write'])));
    rejects(AgentTypeSchema, variant(implementer, (v) => (v.grey = [''])));
  });

  for (const key of ['name', 'system_prompt_file', 'tools', 'skills']) {
    it(`rejects a missing ${key}`, () => rejects(AgentTypeSchema, variant(judge, (v) => delete v[key])));
  }

  it('flags are only ever true', () => {
    rejects(AgentTypeSchema, variant(judge, (v) => (v.git = false)));
    rejects(AgentTypeSchema, variant(implementer, (v) => (v.diagnostics = 'yes')));
  });

  it('active_ms and max_questions are positive integers', () => {
    rejects(AgentTypeSchema, variant(implementer, (v) => (v.active_ms = 0)));
    rejects(AgentTypeSchema, variant(implementer, (v) => (v.max_questions = -1)));
    rejects(AgentTypeSchema, variant(implementer, (v) => (v.max_questions = 1.5)));
  });

  it('rejects an unknown key, naming it (strict, G3)', () => {
    rejectsFile('agents', variant(judge, (v) => (v.bash_prefix = ['npm test'])), /bash_prefix/);
  });
});

describe('policy (§12, §4 Escalation, §5, §4a, G6, G30)', () => {
  it('fills every field from defaults when nothing is given', () => {
    const p: PolicyConfig = PolicySchema.parse({});
    assert.deepEqual(p, POLICY_DEFAULTS);
  });

  it('defaults match §4 Escalation and §12', () => {
    const p = accepts(PolicySchema, {});
    assert.equal(p.defaults.max_attempts, 2);
    assert.deepEqual(p.defaults.rounds, { test: 3, review: 3, qa: 2 });
    assert.equal(p.defaults.active_ms, 45 * MIN);
    assert.equal(p.defaults.priority, 0);
    assert.equal(p.citation_header_words, 40);
    assert.equal(p.swap_quantum_ms, 10 * MIN);
    assert.equal(p.yield_min_hold_ms, 120_000);
    assert.equal(p.wait_classes.urgent.max_wait_ms, 5 * MIN);
    assert.equal(p.wait_classes.patient.max_wait_ms, 30 * MIN);
    assert.equal(p.poll_interval_ms, 5000);
    assert.equal(p.attachment_expiry_polls, 3);
    assert.equal(p.haiku.input_tokens, 8000);
  });

  it('the default executable_config is §4 Bootstrap\'s list', () => {
    const p = accepts(PolicySchema, {});
    assert.deepEqual(p.executable_config, EXECUTABLE_CONFIG_DEFAULT);
  });

  it('accepts the fixture (every pre-item-4 field) unchanged, and fills in the item-4 defaults', () => {
    const given = fixture('policy.json');
    const filled = { ...ITEM4_POLICY_DEFAULTS(), max_cards: 20 };   // defaults the schema fills in (item 4; 3c's max_cards)
    const later = Object.keys(filled);
    assert.deepEqual(Object.keys(given).sort(), Object.keys(POLICY_DEFAULTS).filter((k) => !later.includes(k)).sort());
    const haiku = { ...(given.haiku as object), digest_quiet_ms: 5000, digest_max_wait_ms: 60_000 };   // 3j's keys
    assert.deepEqual(accepts(PolicySchema, given), { ...given, ...filled, haiku });
  });

  it('4b: ask_issue_after_ms is retired: a policy.json that still has it loads, and the key is dropped', () => {
    const p = accepts(PolicySchema, { ask_issue_after_ms: 3_600_000, poll_interval_ms: 4000 });
    assert.equal('ask_issue_after_ms' in p, false);
    assert.equal(p.poll_interval_ms, 4000);
    assert.deepEqual(accepts(PolicySchema, { ask_issue_after_ms: 3_600_000 }), POLICY_DEFAULTS);
    rejects(PolicySchema, { ask_issue_after_mss: 1 });   // still strict for any other key
  });

  it('executable_config is loaded as given, order kept, not merged with the default', () => {
    const p = accepts(PolicySchema, { executable_config: ['Makefile', '.claude/'] });
    assert.deepEqual(p.executable_config, ['Makefile', '.claude/']);
    assert.deepEqual(accepts(PolicySchema, { executable_config: [] }).executable_config, []);
  });

  it('a partly given nested object keeps the defaults of the rest', () => {
    const p = accepts(PolicySchema, { defaults: { max_attempts: 5 } });
    assert.equal(p.defaults.max_attempts, 5);
    assert.deepEqual(p.defaults.rounds, { test: 3, review: 3, qa: 2 });
    assert.equal(p.defaults.active_ms, 45 * MIN);
    const q = accepts(PolicySchema, { defaults: { rounds: { qa: 1 } }, wait_classes: { urgent: { max_wait_ms: MIN } } });
    assert.deepEqual(q.defaults.rounds, { test: 3, review: 3, qa: 1 });
    assert.deepEqual(q.wait_classes, { urgent: { max_wait_ms: MIN }, patient: { max_wait_ms: 30 * MIN } });
  });

  it('given values win over defaults', () => {
    const p = accepts(PolicySchema, { swap_quantum_ms: 5 * MIN, retention_days: 7, defaults: { priority: -2 } });
    assert.equal(p.swap_quantum_ms, 5 * MIN);
    assert.equal(p.retention_days, 7);
    assert.equal(p.defaults.priority, -2);
  });

  it('evidence_grace_days: 7 by default, a positive integer, anything else refused (10b)', () => {
    assert.equal(accepts(PolicySchema, {}).evidence_grace_days, 7);
    assert.equal(accepts(PolicySchema, { evidence_grace_days: 3 }).evidence_grace_days, 3);
    for (const bad of [0, -1, 1.5, '7', null]) rejects(PolicySchema, { evidence_grace_days: bad });
  });

  it('priority is an integer (G30)', () => {
    rejects(PolicySchema, { defaults: { priority: 1.5 } });
    rejects(PolicySchema, { defaults: { priority: '0' } });
  });

  it('rejects out-of-range numbers', () => {
    rejects(PolicySchema, { defaults: { max_attempts: 0 } });
    rejects(PolicySchema, { defaults: { rounds: { test: -1 } } });
    rejects(PolicySchema, { poll_interval_ms: 0 });
    rejects(PolicySchema, { attachment_expiry_polls: 1.5 });
    rejects(PolicySchema, { citation_header_words: '40' });
    rejects(PolicySchema, { wait_classes: { urgent: { max_wait_ms: -1 } } });
    rejects(PolicySchema, { parcel_caps: { items: 0 } });
  });

  it('round names are test, review and qa only; wait classes urgent and patient only', () => {
    rejects(PolicySchema, { defaults: { rounds: { lint: 2 } } });
    rejects(PolicySchema, { wait_classes: { relaxed: { max_wait_ms: MIN } } });
  });

  it('executable_config entries are non-empty strings', () => {
    rejects(PolicySchema, { executable_config: [''] });
    rejects(PolicySchema, { executable_config: '.claude/' });
  });

  it('rejects an unknown key at any depth, naming it (strict, G3)', () => {
    rejectsFile('policy', { ask_timeout_ms: 1000 }, /ask_timeout_ms/); // §6: there are no ask timeouts
    rejects(PolicySchema, { defaults: { timeout_ms: 1 } });
    rejects(PolicySchema, { haiku: { model: 'haiku' } });
    // 3j: the digester ticks every 1 s, so the quiet time is at least that, and the max wait is above it
    rejects(PolicySchema, { haiku: { digest_quiet_ms: 999 } });
    rejects(PolicySchema, { haiku: { digest_quiet_ms: 5000, digest_max_wait_ms: 5000 } });
    rejects(PolicySchema, { haiku: { digest_max_wait_ms: 4000 } });   // below the default quiet time
    accepts(PolicySchema, { haiku: { digest_quiet_ms: 1000, digest_max_wait_ms: 1001 } });
  });
});

describe('loops (§4 Loop detection)', () => {
  it('fills the starting values when nothing is given', () => {
    const l: LoopsConfig = LoopsSchema.parse({});
    assert.deepEqual(l, LOOPS_DEFAULTS);
  });

  it('accepts the fixture unchanged', () => {
    const given = fixture('loops.json');
    assert.deepEqual(accepts(LoopsSchema, given), given);
  });

  it('a partly given ngram keeps the defaults of the rest', () => {
    const l = accepts(LoopsSchema, { seq_repeats: 5, ngram: { n: 4 } });
    assert.equal(l.seq_repeats, 5);
    assert.equal(l.seq_max_len, 4);
    assert.deepEqual(l.ngram, { ...LOOPS_DEFAULTS.ngram, n: 4 });
  });

  it('counts and times are positive integers', () => {
    rejects(LoopsSchema, { seq_max_len: 0 });
    rejects(LoopsSchema, { seq_repeats: 1.5 });
    rejects(LoopsSchema, { error_streak: -1 });
    rejects(LoopsSchema, { no_progress_ms: 0 });
    rejects(LoopsSchema, { ngram: { min_output_tokens: 0 } });
    rejects(LoopsSchema, { ngram: { window: 2.5 } });
  });

  it('the n-gram threshold is a fraction in (0, 1]', () => {
    accepts(LoopsSchema, { ngram: { threshold: 1 } });
    rejects(LoopsSchema, { ngram: { threshold: 0 } });
    rejects(LoopsSchema, { ngram: { threshold: 1.5 } });
  });

  it('rejects an unknown key at any depth', () => {
    rejectsFile('loops', { seq_len: 4 }, /seq_len/);
    rejects(LoopsSchema, { ngram: { size: 4 } });
  });
});

describe('merge (§12, §4 Merge, §4 Bootstrap, G18)', () => {
  const merge = fixture('projects/local/afward/scratch.merge.json');

  it('accepts the fixture, typed as MergeConfig', () => {
    const m: MergeConfig = MergeSchema.parse(merge);
    assert.equal(m.land, 'pr');
    assert.equal(m.approval, 'report');
  });

  it('land is pr or build', () => {
    rejects(MergeSchema, variant(merge, (v) => (v.land = 'push')));
    assert.equal('remote' in MergeSchema.parse(variant(merge, (v) => (v.remote = 'origin'))), false, 'remote is retired (2026-11-15)');
    rejects(MergeSchema, variant(merge, (v) => delete v.land));
  });

  it('approval is standing or report', () => {
    accepts(MergeSchema, variant(merge, (v) => (v.approval = 'standing')));
    rejects(MergeSchema, variant(merge, (v) => (v.approval = 'auto')));
    rejects(MergeSchema, variant(merge, (v) => delete v.approval));
    // D-P7: spec_approval is optional, user or notice.
    accepts(MergeSchema, variant(merge, (v) => (v.spec_approval = 'notice')));
    rejects(MergeSchema, variant(merge, (v) => (v.spec_approval = 'off')));
  });

  it('build is required when land is build', () => {
    rejectsFile('merge', variant(merge, (v) => (v.land = 'build')), /build/);
    const m = accepts(MergeSchema, variant(merge, (v) => {
      v.land = 'build'; v.build = 'make dist'; delete v.remote; delete v.ci_checks;
    }));
    assert.equal(m.build, 'make dist');
  });

  for (const key of ['target', 'unit_test', 'ecosystems', 'inputs', 'build_scripts', 'network_exceptions']) {
    it(`rejects a missing ${key}`, () => rejects(MergeSchema, variant(merge, (v) => delete v[key])));
  }

  it('remote and ci_checks are optional', () => {
    accepts(MergeSchema, variant(merge, (v) => { delete v.remote; delete v.ci_checks; }));
  });

  it('a network exception names its package and hosts', () => {
    rejects(MergeSchema, variant(merge, (v) => delete v.network_exceptions[0].hosts));
    rejects(MergeSchema, variant(merge, (v) => delete v.network_exceptions[0].package));
    rejects(MergeSchema, variant(merge, (v) => (v.network_exceptions[0].hosts = [''])));
  });

  it('rejects an unknown key at any depth', () => {
    rejectsFile('merge', variant(merge, (v) => (v.target_branch = 'main')), /target_branch/);
    rejects(MergeSchema, variant(merge, (v) => (v.network_exceptions[0].ports = [443])));
  });
});

describe('esa-profiles (§12; ESA validateProfiles)', () => {
  const profiles = fixture('esa-profiles.json');

  it('accepts the fixture, typed as Record<string, EsaProfile>', () => {
    const p: Record<string, EsaProfile> = EsaProfilesSchema.parse(profiles);
    assert.equal(p.flash?.model, 'Qwen3.8-Flash-Next');
    assert.deepEqual(p.fix?.sampling, { temperature: 0.4, top_p: 0.95 });
  });

  it('accepts an empty file and a profile with only a model', () => {
    accepts(EsaProfilesSchema, {});
    accepts(EsaProfilesSchema, { bare: { model: 'Qwen3.8-27B' } });
  });

  it('a profile needs a non-empty model', () => {
    rejects(EsaProfilesSchema, { bare: {} });
    rejects(EsaProfilesSchema, { bare: { model: '' } });
    rejects(EsaProfilesSchema, { bare: 'Qwen3.8-27B' });
  });

  for (const key of ['model', 'messages', 'stream']) {
    it(`sampling may not set ${key}`, () => {
      rejectsFile('esa-profiles', variant(profiles, (v) => (v.fix.sampling[key] = key === 'stream' ? true : 'x')), /sampling/);
    });
  }

  it('sampling is an object', () => {
    rejects(EsaProfilesSchema, variant(profiles, (v) => (v.fix.sampling = [0.4])));
    rejects(EsaProfilesSchema, variant(profiles, (v) => (v.fix.sampling = 0.4)));
  });

  it('kinds is a non-empty list of code and research', () => {
    accepts(EsaProfilesSchema, variant(profiles, (v) => (v.fix.kinds = ['research'])));
    rejects(EsaProfilesSchema, variant(profiles, (v) => (v.fix.kinds = [])));
    rejects(EsaProfilesSchema, variant(profiles, (v) => (v.fix.kinds = ['chat'])));
  });

  it("thinking is one of ESA's levels", () => {
    for (const level of ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
      accepts(EsaProfilesSchema, variant(profiles, (v) => (v.fix.thinking = level)));
    }
    rejects(EsaProfilesSchema, variant(profiles, (v) => (v.fix.thinking = 'extreme')));
  });

  it('profile names use letters, digits, ".", "_" or "-"', () => {
    accepts(EsaProfilesSchema, { 'flash_v2.1-q8': { model: 'm' } });
    rejects(EsaProfilesSchema, { 'has space': { model: 'm' } });
    rejects(EsaProfilesSchema, { 'a/b': { model: 'm' } });
  });

  it('rejects an unknown profile key, naming it (strict, G3)', () => {
    rejectsFile('esa-profiles', variant(profiles, (v) => (v.fix.temperature = 0.4)), /temperature/);
  });
});

describe('projects (§12, §2b)', () => {
  const project = fixture('projects/local/afward/scratch.json');

  it('accepts the fixture, typed as ProjectConfig without the path key', () => {
    const p: Omit<ProjectConfig, 'key'> = ProjectSchema.parse(project);
    assert.equal(p.account, 'owner');
    assert.equal(p.checkout, '/home/owner/src/scratch');
  });

  it('a checkout must be absolute (G33)', () => {
    rejects(ProjectSchema, { account: 'owner', checkout: '~/src/x' });
    rejects(ProjectSchema, { account: 'owner', checkout: 'src/x' });
  });

  it('forge_remote and checkout are optional', () => {
    accepts(ProjectSchema, { account: 'second' });
    accepts(ProjectSchema, { account: 'owner', forge_remote: 'git@github.com:afward/scratch.git' });
  });

  it('account is required and non-empty', () => {
    rejects(ProjectSchema, {});
    rejects(ProjectSchema, { account: '' });
  });

  it('rejects a key field (the path gives it) and any unknown key', () => {
    rejects(ProjectSchema, { account: 'owner', key: 'local/afward/scratch' });
    rejectsFile('projects', { account: 'owner', remote: 'origin' }, /remote/);
  });
});

describe('templates, shape only (§2.4 TemplateDef; semantics are 4a)', () => {
  const linear = fixture('templates/linear.json');

  it('accepts every fixture template', () => {
    for (const name of ['linear', 'checked', 'software-like', 'spec-like', 'qa-like']) {
      const t = accepts(TemplateSchema, fixture(`templates/${name}.json`));
      assert.equal(t.name, name);
    }
  });

  it('function is one of produce, check, revise, act, spawn, join', () => {
    rejects(TemplateSchema, variant(linear, (v) => (v.nodes[0].function = 'review')));
  });

  it('workspace is git', () => {
    rejects(TemplateSchema, variant(linear, (v) => (v.workspace = 'none')));
  });

  it('node rounds and template rounds use the round names', () => {
    rejects(TemplateSchema, variant(linear, (v) => (v.nodes[0].rounds = 'lint')));
    rejects(TemplateSchema, variant(linear, (v) => (v.rounds = { lint: 2 })));
  });

  it('approval is merge or spec (D-P7); ask_rung is judge or fable', () => {
    rejects(TemplateSchema, variant(linear, (v) => (v.nodes[0].approval = 'deploy')));
    accepts(TemplateSchema, variant(linear, (v) => (v.nodes[0].approval = 'spec')));
    accepts(TemplateSchema, variant(linear, (v) => (v.nodes[0].ask_rung = 'fable')));
    rejects(TemplateSchema, variant(linear, (v) => (v.nodes[0].ask_rung = 'user')));
  });

  it('rejects missing name, input or nodes', () => {
    rejects(TemplateSchema, variant(linear, (v) => delete v.name));
    rejects(TemplateSchema, variant(linear, (v) => delete v.input));
    rejects(TemplateSchema, variant(linear, (v) => delete v.nodes));
    rejects(TemplateSchema, variant(linear, (v) => delete v.nodes[0].id));
  });

  it('rejects an unknown key on a node or the template', () => {
    rejectsFile('templates', variant(linear, (v) => (v.nodes[1].sendback = ['a'])), /sendback/);
    rejects(TemplateSchema, variant(linear, (v) => (v.version = 2)));
  });

  it('spawn and parent are strict and need both their fields', () => {
    const spec = fixture('templates/spec-like.json');
    const software = fixture('templates/software-like.json');
    rejects(TemplateSchema, variant(spec, (v) => (v.nodes[4].spawn.each = true)));
    rejects(TemplateSchema, variant(spec, (v) => delete v.nodes[4].spawn.over));
    rejects(TemplateSchema, variant(spec, (v) => delete v.nodes[4].spawn.template));
    rejects(TemplateSchema, variant(software, (v) => (v.parent.node = 'spawn-cards')));
    rejects(TemplateSchema, variant(software, (v) => delete v.parent.spawn_node));
    rejects(TemplateSchema, variant(software, (v) => delete v.parent.template));
  });
});

describe('parseFile', () => {
  it('knows every file kind', () => {
    assert.deepEqual([...FILE_KINDS].sort(),
      ['accounts', 'agents', 'endpoints', 'esa-profiles', 'loops', 'merge', 'policy', 'projects', 'templates']);
  });

  it('returns the parsed value on success', () => {
    const r = parseFile('loops', '{}');
    assert.equal(r.ok, true);
    if (r.ok) assert.deepEqual(r.value, LOOPS_DEFAULTS);
  });

  it('a JSON syntax error is { ok: false } with a message, not a throw', () => {
    const r = parseFile('policy', '{ "retention_days": 30, }');
    assert.equal(r.ok, false);
    if (!r.ok) assert.ok(r.message.length > 0);
  });

  it('a non-object document is rejected', () => {
    for (const text of ['[]', '"x"', 'null', '3']) assert.equal(parseFile('policy', text).ok, false, text);
  });

  it('a schema message names the nested path', () => {
    const owner = fixture('accounts/owner.json');
    rejectsFile('accounts', variant(owner, (v) => (v.anthropic.pacing.max_ms = 'soon')), /max_ms/);
  });
});

// ---- the basic fixture tree (§3 Item 2a) ----

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [relative(BASIC, p).split(sep).join('/')];
  });
}

/** Where each file kind lives in a config dir (DESIGN §12, G18); 'text' is markdown with no schema. */
function kindOf(rel: string): FileKind | 'text' | undefined {
  const top: Record<string, FileKind> = {
    'endpoints.json': 'endpoints', 'policy.json': 'policy', 'loops.json': 'loops', 'esa-profiles.json': 'esa-profiles',
  };
  if (top[rel]) return top[rel];
  if (/^accounts\/[^/]+\.json$/.test(rel)) return 'accounts';
  if (/^agents\/[^/]+\.json$/.test(rel)) return 'agents';
  if (/^templates\/[^/]+\.json$/.test(rel)) return 'templates';
  if (/^projects\/[^/]+\/[^/]+\/[^/]+\.merge\.json$/.test(rel)) return 'merge';
  if (/^projects\/[^/]+\/[^/]+\/[^/]+\.json$/.test(rel)) return 'projects';
  if (/^(skills|prompts)\/[^/]+\.md$/.test(rel)) return 'text';
  return undefined;
}

const AGENT_TYPES = ['fact-gatherer', 'test-writer', 'implementer', 'reviewer', 'fixer', 'judge', 'fable', 'haiku'];
const TEMPLATES = ['linear', 'checked', 'software-like', 'spec-like', 'qa-like'];

describe('basic fixture tree', () => {
  const files = walk(BASIC);

  it('every file in the tree passes its schema', () => {
    for (const rel of files) {
      const kind = kindOf(rel);
      assert.ok(kind, `${rel}: not a config file location`);
      if (kind === 'text') {
        assert.ok(readFileSync(join(BASIC, rel), 'utf8').trim().length > 0, `${rel} is empty`);
        continue;
      }
      const r = parseFile(kind, readFileSync(join(BASIC, rel), 'utf8'));
      assert.ok(r.ok, `${rel}: ${r.ok ? '' : r.message}`);
    }
  });

  it('is complete: two accounts, endpoints, eight agent types, five templates, loops, policy, profiles, a project and its merge file, a skill', () => {
    const set = new Set(files);
    for (const rel of [
      'accounts/owner.json', 'accounts/second.json', 'endpoints.json', 'loops.json', 'policy.json', 'esa-profiles.json',
      'projects/local/afward/scratch.json', 'projects/local/afward/scratch.merge.json', 'skills/review.md',
      ...AGENT_TYPES.map((t) => `agents/${t}.json`), ...TEMPLATES.map((t) => `templates/${t}.json`),
    ]) assert.ok(set.has(rel), `missing ${rel}`);
    assert.deepEqual(files.filter((f) => f.startsWith('accounts/')).sort(), ['accounts/owner.json', 'accounts/second.json']);
    assert.deepEqual(files.filter((f) => f.startsWith('agents/')).length, AGENT_TYPES.length);
    assert.ok(!files.some((f) => /\.(token|github|key)$/.test(f)), 'no secrets in fixtures');
  });

  // The tree must also hold together, so 2b's loader, 4a's validator and 7b's monitor load it with no errors.
  it('holds together across files (names, profiles, models, performers, skills, prompts, accounts)', () => {
    const endpoints = fixture('endpoints.json');
    const profiles = fixture('esa-profiles.json');
    const local = new Set(Object.keys(endpoints['llama-router'].models));
    const anthropic = new Set(Object.keys(endpoints.anthropic.models));
    for (const [name, p] of Object.entries<Json>(profiles)) assert.ok(local.has(p.model), `profile ${name}: ${p.model}`);
    let engineers = 0;
    const names = new Set<string>();
    for (const acct of ['owner', 'second']) {
      const a = fixture(`accounts/${acct}.json`);
      if (a.engineer) engineers++;
      for (const n of a.names) { assert.ok(!names.has(n), `name ${n} shared`); names.add(n); }
    }
    assert.equal(engineers, 1);
    for (const t of AGENT_TYPES) {
      const a = fixture(`agents/${t}.json`);
      assert.equal(a.name, t, `agents/${t}.json name`);
      if (a.profile) assert.ok(profiles[a.profile], `${t}: profile ${a.profile}`);
      if (a.model) assert.ok(anthropic.has(a.model), `${t}: model ${a.model}`);
      for (const s of a.skills) assert.ok(existsSync(join(BASIC, 'skills', `${s}.md`)), `${t}: skill ${s}`);
      assert.ok(existsSync(join(BASIC, a.system_prompt_file)), `${t}: ${a.system_prompt_file}`);
    }
    const performer = (by: string) =>
      AGENT_TYPES.includes(by) || by === 'judge' || by === 'user' || /^(script|external):[\w-]+$/.test(by);
    for (const name of TEMPLATES) {
      const t = fixture(`templates/${name}.json`);
      assert.equal(t.name, name);
      for (const n of t.nodes) {
        if (n.by !== undefined) assert.ok(performer(n.by), `${name}.${n.id}: by ${n.by}`);
        if (n.spawn) assert.ok(TEMPLATES.includes(n.spawn.template), `${name}.${n.id}: spawn ${n.spawn.template}`);
      }
      if (t.parent) {
        const parent = fixture(`templates/${t.parent.template}.json`);
        const spawn = parent.nodes.find((n: Json) => n.id === t.parent.spawn_node);
        assert.equal(spawn?.spawn?.template, name, `${name}: parent spawn node`);
      }
    }
    assert.ok(['owner', 'second'].includes(fixture('projects/local/afward/scratch.json').account));
  });
});
