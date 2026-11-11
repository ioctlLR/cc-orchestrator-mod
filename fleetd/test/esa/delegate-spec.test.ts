// Sub-item 1b, part 2: buildDelegate, one fleetd attempt as ESA's DelegateSpec (STEP-2-PLAN §2.2, §3 1b;
// DESIGN §2a X4–X8, X10, X12; §6 Sandboxes, Minimal context, Skills; §4 Bootstrap "passes no dep_dirs").
//
// Seams the implementer provides, in src/esa/delegate-spec.ts. Pure: no fs, no clock, no engine. The caller (1c)
// reads the prompt and skill files and builds the lease and the policy hook.
//
//   import type { DelegateSpec, LeaseHandle, PolicyHook } from 'external-subagents/core';
//   import type { AgentType, EsaProfile } from '../config/types.ts';
//   import type { Fn, TaskId } from '../domain.ts';
//
//   /** The part of §2.1's LaunchSpec this needs (LaunchSpec, with task: TaskRow, satisfies it structurally). */
//   export interface DelegateAttempt {
//     task: { id: TaskId; fn: Fn | null }; attemptN: number; type: AgentType;
//     worktree: string; artifactDir: string; exchangeDir: string; firstTurn: string; handoff?: string;
//   }
//   export interface DelegateInput {
//     spec: DelegateAttempt; profile: string; profiles: Record<string, EsaProfile>;   // cfg.esaProfiles
//     lease: LeaseHandle; onToolCall: PolicyHook; jobDir: string;
//     prompt: string;                    // the type's system_prompt_file text
//     skills: Record<string, string>;    // skill name → its markdown text (may hold more than the type declares)
//   }
//   export function buildDelegate(i: DelegateInput): DelegateSpec;
//   /** <esaState>/jobs/<task>-<attemptN> (§3 1b; X5; safe beside ESA's own j-<hex> job ids; G93 rejected:
//    *  a replacement reuses its attempt's dir). */
//   export function jobDirFor(esaState: string, task: TaskId, attemptN: number): string;
//
// Pins (each a test below):
//   - kind 'code'; task = firstTurn; profile as given; worktree; commit false; job_dir = jobDir (X5).
//   - No cwd, base, dep_dirs or on_busy (X4: on_busy with a lease is an ESA error; X5; §4 Bootstrap).
//   - lease and onToolCall are passed through as the same objects (X1, X4).
//   - result_tools = resultTools({ review: task.fn === 'check' }) from src/esa/result-tools.ts (X6, §10; G91
//     accepted: result tools per task, review required for a check task; routing.ts:75 stays a backstop).
//   - Relative-path refusals name the field or say "absolute" in their message.
//   - tools = the type's pi tools (its fleet tools removed); system_append = the type's prompt, then the skills it declares in declared
//     order; never the first turn (stable text first, so tasks of one type share a prefix: §6 Minimal context).
//   - ro_binds [exchangeDir]; rw_binds [artifactDir]; spill_dir artifactDir (X7, X12, R8). The git dir is not
//     passed: ESA binds the worktree's git common dir read-only itself (X5).
//   - home_binds from the type, `writable: true` → `rw: true`, otherwise read-only; none → none (X7).
//   - max_questions from the type, 0 kept (it turns questions off); absent → undefined, ESA's default (X8); 0 when
//     the type does not list fleet_ask (D-P19(2)).
//   - result_tools: only the fleet tools the type lists that the task's role allows (D-P19(2)).
//   - handoff from the spec when given (X10), else undefined.
//   - Refusals (throw, nothing returned): a type with network: true (§6, D-P1; step 1 already rejects it); a
//     profile not in esa-profiles.json (message names it); a declared skill with no text (names it); a
//     relative worktree, artifactDir, exchangeDir or jobDir.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import type { HomeBind, LeaseHandle, PolicyHook } from 'external-subagents/core';
import type { AgentType, EsaProfile } from '../../src/config/types.ts';
import { buildDelegate, jobDirFor } from '../../src/esa/delegate-spec.ts';
import type { DelegateAttempt, DelegateInput } from '../../src/esa/delegate-spec.ts';
import { resultTools } from '../../src/esa/result-tools.ts';

const ROOT = '/var/fleet-test';
const PROFILES: Record<string, EsaProfile> = { implement: { model: 'qwen-27b', kinds: ['code'] }, flash: { model: 'flash' } };

function type(over: Partial<AgentType> = {}): AgentType {
  return {
    name: 'implementer', profile: 'implement', system_prompt_file: 'prompts/implementer.md',
    tools: ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls', 'fleet_handoff', 'fleet_escalate', 'fleet_ask'], read_only: false, mcp: [], skills: [], scope: 'project', ...over,
  };
}

function attempt(over: Partial<DelegateAttempt> = {}): DelegateAttempt {
  return {
    task: { id: 42, fn: 'produce', node: 'tests', performer: { kind: 'agent', type: 'implementer' } }, attemptN: 1, type: type(),
    worktree: `${ROOT}/worktrees/7`, artifactDir: `${ROOT}/tasks/42/artifacts`, exchangeDir: `${ROOT}/tasks/42/exchange/1`,
    firstTurn: 'TASK-MANIFEST: card src/card.md lines 1-40', ...over,
  };
}

const lease: LeaseHandle = { model: 'qwen-27b', id: () => 'lease-1', need: async () => {}, idle: () => {} };
const onToolCall: PolicyHook = () => 'allow';

function input(over: Partial<DelegateInput> = {}): DelegateInput {
  return {
    spec: attempt(), profile: 'implement', profiles: PROFILES, lease, onToolCall,
    jobDir: `${ROOT}/esa/jobs/42-1`, prompt: 'PROMPT-IMPLEMENTER', skills: {}, ...over,
  };
}

function normHome(b: HomeBind): { path: string; rw: boolean } {
  return typeof b === 'string' ? { path: b, rw: false } : { path: b.path, rw: b.rw === true };
}

test('a code job in fleetd\'s worktree, uncommitted, results in the job dir, the manifest as the task (X5)', () => {
  const d = buildDelegate(input());
  assert.equal(d.kind, 'code');
  assert.equal(d.task, 'TASK-MANIFEST: card src/card.md lines 1-40');
  assert.equal(d.profile, 'implement');
  assert.equal(d.worktree, `${ROOT}/worktrees/7`);
  assert.equal(d.commit, false);
  assert.equal(d.job_dir, `${ROOT}/esa/jobs/42-1`);
});

test('no cwd, base, dep_dirs or on_busy; the lease and the policy hook are passed through (X1, X4)', () => {
  const d = buildDelegate(input());
  for (const k of ['cwd', 'base', 'dep_dirs', 'on_busy'] as const) assert.equal(d[k], undefined, k);
  assert.equal(d.lease, lease);
  assert.equal(d.onToolCall, onToolCall);
});

test('result tools: fleetd\'s two, with review required only for a check (review) task (X6, §10)', () => {
  assert.deepEqual(buildDelegate(input()).result_tools, resultTools({ review: false }));
  const review = buildDelegate(input({ spec: attempt({ task: { id: 42, fn: 'check', node: 'review', performer: { kind: 'agent', type: 'reviewer' } } }) }));
  assert.deepEqual(review.result_tools, resultTools({ review: true }));
});

test('D-P19(2): the result tools are the type\'s listed fleet tools its role allows (classify.ts roleRefusal)', () => {
  const judge = type({ tools: ['read', 'fleet_handoff', 'fleet_verdict', 'fleet_answer', 'fleet_escalate'] });
  const names = (task: DelegateAttempt['task']) => buildDelegate(input({ spec: attempt({ type: judge, task }) })).result_tools!.map((t) => t.name);
  assert.deepEqual(names({ id: 42, fn: 'check', node: 'judge-tests', performer: { kind: 'judge' } }), ['fleet_escalate', 'fleet_verdict'], 'a judge\'s check');
  assert.deepEqual(names({ id: 42, fn: 'check', node: '@question', performer: { kind: 'judge' } }), ['fleet_escalate', 'fleet_answer'], 'a question rung');
  assert.deepEqual(names({ id: 42, fn: 'check', node: 'review', performer: { kind: 'agent', type: 'reviewer' } }), ['fleet_handoff', 'fleet_escalate'], 'an agent\'s check');
  assert.deepEqual(names({ id: 42, fn: 'produce', node: 'tests', performer: { kind: 'agent', type: 'x' } }), ['fleet_handoff', 'fleet_escalate'], 'a producer');
});

test('tools are the type\'s; system_append is its prompt then its declared skills in order, never the first turn', () => {
  const t = type({ tools: ['read', 'grep', 'ls', 'fleet_handoff', 'fleet_ask'], skills: ['testing', 'style'] });
  const d = buildDelegate(input({
    spec: attempt({ type: t }), prompt: 'PROMPT-REVIEWER',
    skills: { style: 'SKILL-STYLE', testing: 'SKILL-TESTING', unused: 'SKILL-UNUSED' },
  }));
  const tools = typeof d.tools === 'string' ? d.tools.split(',') : d.tools;
  assert.deepEqual(tools, ['read', 'grep', 'ls'], 'the fleet tools are not pi\'s (D-P19(2))');
  const s = d.system_append ?? '';
  assert.ok(s.startsWith('PROMPT-REVIEWER'), 'the prompt comes first');
  const iTesting = s.indexOf('SKILL-TESTING');
  const iStyle = s.indexOf('SKILL-STYLE');
  assert.ok(iTesting > 0 && iStyle > iTesting, 'skills follow the prompt in the type\'s declared order');
  assert.ok(!s.includes('SKILL-UNUSED'), 'a skill the type does not declare is not included');
  assert.ok(!s.includes('TASK-MANIFEST'), 'the first turn is the task, never the system text');
  const bare = buildDelegate(input());
  assert.equal((bare.system_append ?? '').trim(), 'PROMPT-IMPLEMENTER');
});

test('binds: exchange dir read-only, artifact dir writable and the spill dir (X7, X12)', () => {
  const d = buildDelegate(input());
  assert.deepEqual(d.ro_binds, [`${ROOT}/tasks/42/exchange/1`]);
  assert.deepEqual(d.rw_binds, [`${ROOT}/tasks/42/artifacts`]);
  assert.equal(d.spill_dir, `${ROOT}/tasks/42/artifacts`);
});

test('home_binds come from the type, writable → rw, read-only otherwise; none → none', () => {
  const t = type({ home_binds: [{ path: '.cache/uv' }, { path: '~/.cargo/bin', writable: false }, { path: '.npm', writable: true }] });
  const d = buildDelegate(input({ spec: attempt({ type: t }) }));
  assert.deepEqual((d.home_binds ?? []).map(normHome), [
    { path: '.cache/uv', rw: false }, { path: '~/.cargo/bin', rw: false }, { path: '.npm', rw: true },
  ]);
  assert.deepEqual(buildDelegate(input()).home_binds ?? [], []);
});

test('max_questions from the type, 0 kept; absent leaves ESA\'s default (X8)', () => {
  const q = (n?: number) => buildDelegate(input({ spec: attempt({ type: type(n === undefined ? {} : { max_questions: n }) }) }));
  assert.equal(q(3).max_questions, 3);
  assert.equal(q(0).max_questions, 0, '0 turns questions off and must not fall back to a default');
  assert.equal(q().max_questions, undefined);
  // D-P19(2): fleet_ask not listed → questions off, whatever max_questions says.
  const unlisted = (n?: number) => buildDelegate(input({ spec: attempt({ type: type({ tools: ['read', 'fleet_handoff'], ...(n === undefined ? {} : { max_questions: n }) }) }) }));
  assert.equal(unlisted().max_questions, 0);
  assert.equal(unlisted(3).max_questions, 0);
});

test('a replacement starts from its handoff (X10); a first launch has none', () => {
  assert.equal(buildDelegate(input()).handoff, undefined);
  const d = buildDelegate(input({ spec: attempt({ handoff: 'HANDOFF: parser half done' }) }));
  assert.equal(d.handoff, 'HANDOFF: parser half done');
});

test('refusals: a network type, an unknown profile, a declared skill with no text', () => {
  assert.throws(() => buildDelegate(input({ spec: attempt({ type: type({ network: true }) }) })), /network/);
  assert.throws(() => buildDelegate(input({ profile: 'no-such-profile' })), /no-such-profile/);
  assert.throws(() => buildDelegate(input({ profile: 'constructor' })), /constructor/, 'an inherited key is not a profile');
  assert.throws(() => buildDelegate(input({ spec: attempt({ type: type({ skills: ['ghost-skill'] }) }) })), /ghost-skill/);
});

test('refusals: relative paths', () => {
  assert.throws(() => buildDelegate(input({ jobDir: 'esa/jobs/42-1' })), /absolute|jobDir|job_dir/);
  assert.throws(() => buildDelegate(input({ spec: attempt({ worktree: 'worktrees/7' }) })), /absolute|worktree/);
  assert.throws(() => buildDelegate(input({ spec: attempt({ artifactDir: 'tasks/42/artifacts' }) })), /absolute|artifactDir/);
  assert.throws(() => buildDelegate(input({ spec: attempt({ exchangeDir: 'tasks/42/exchange/1' }) })), /absolute|exchangeDir/);
});

test('jobDirFor: <esaState>/jobs/<task>-<attemptN>, absolute', () => {
  assert.equal(jobDirFor('/s/esa', 42, 1), path.join('/s/esa', 'jobs', '42-1'));
  assert.equal(jobDirFor('/s/esa', 7, 3), '/s/esa/jobs/7-3');
  assert.ok(path.isAbsolute(jobDirFor('/s/esa', 7, 3)));
});

test('D-P10: a Gradle build environment adds its env without PATH, its cache read-only and its scratch writable', () => {
  const bare = buildDelegate(input());
  assert.equal(bare.env, undefined, 'no env without a build');
  const d = buildDelegate(input({ build: { env: { JAVA_HOME: '/j', FLEET_GRADLE: '/c/dist/g/bin/gradle', PATH: '/c/dist/g/bin:/usr/bin' }, ro: ['/pkg/gradle'], rw: ['/jobs/42-1/gradle-scratch'] } }));
  assert.deepEqual(d.env, { JAVA_HOME: '/j', FLEET_GRADLE: '/c/dist/g/bin/gradle' }, 'ESA refuses PATH');
  assert.deepEqual(d.ro_binds, [...bare.ro_binds!, '/pkg/gradle']);
  assert.deepEqual(d.rw_binds, [...bare.rw_binds!, '/jobs/42-1/gradle-scratch']);
});
