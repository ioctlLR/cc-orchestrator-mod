// delegate-spec: one fleetd attempt as ESA's DelegateSpec (STEP-2-PLAN §2.2, §3 1b;
// DESIGN §2a X4–X8, X10, X12; §6 Sandboxes, Minimal context, Skills; §4 Bootstrap "passes no dep_dirs").
//
// Pure: no fs, no clock, no engine. The caller (1c) reads the prompt and skill files and
// builds the lease and the policy hook. The spec runs a code job in fleetd's own worktree
// (X5: no cwd, base, dep_dirs or on_busy; commit false; job_dir the job dir), with fleetd's
// result tools (X6), the type's pi tools and prompt-then-skills system text (X7, §6), the
// exchange dir read-only and the artifact dir writable and the spill dir (X7, X12, R8),
// home_binds and max_questions from the type (X7, X8) and the attempt's handoff (X10).

import path from 'node:path';
import type { DelegateSpec, HomeBind, LeaseHandle, PolicyHook } from 'external-subagents/core';
import type { AgentType, EsaProfile } from '../config/types.ts';
import type { Fn, Performer, TaskId } from '../domain.ts';
import { log } from '../util/log.ts';
import { builtinTools, offeredFleetTools } from '../policy/classify.ts';
import { resultTools } from './result-tools.ts';

/** The part of §2.1's LaunchSpec this needs (LaunchSpec, with task: TaskRow, satisfies it structurally). */
export interface DelegateAttempt {
  task: { id: TaskId; fn: Fn | null; node: string; performer: Performer | null };
  attemptN: number;
  type: AgentType;
  worktree: string;
  artifactDir: string;
  exchangeDir: string;
  firstTurn: string;
  handoff?: string;
}

export interface DelegateInput {
  spec: DelegateAttempt;
  profile: string;
  profiles: Record<string, EsaProfile>;   // cfg.esaProfiles
  lease: LeaseHandle;
  onToolCall: PolicyHook;
  jobDir: string;
  prompt: string;                    // the type's system_prompt_file text
  skills: Record<string, string>;    // skill name → its markdown text (may hold more than the type declares)
  /** D-P10: a Gradle project's offline build environment (gradle.ts gradleSpec); PATH is ESA's, so it is dropped. */
  build?: { env: Record<string, string>; ro: string[]; rw: string[] };
}

/** <esaState>/jobs/<task>-<attemptN> (§3 1b; X5; safe beside ESA's own j-<hex> job ids; G93 rejected:
 *  a replacement reuses its attempt's dir). */
export function jobDirFor(esaState: string, task: TaskId, attemptN: number): string {
  return path.join(esaState, 'jobs', `${task}-${attemptN}`);
}

function absolute(field: string, p: string): string {
  if (!path.isAbsolute(p)) throw new Error(`${field} must be an absolute path, got ${p}`);
  return p;
}

export function buildDelegate(i: DelegateInput): DelegateSpec {
  const { spec } = i;
  const t = spec.type;
  if (t.network) throw new Error(`agent type ${t.name} has network: true; fleetd does not run networked local workers`);
  if (!Object.hasOwn(i.profiles, i.profile)) throw new Error(`unknown profile ${i.profile}`);
  const worktree = absolute('worktree', spec.worktree);
  const artifactDir = absolute('artifactDir', spec.artifactDir);
  const exchangeDir = absolute('exchangeDir', spec.exchangeDir);
  const jobDir = absolute('jobDir', i.jobDir);

  // The type's prompt, then its declared skills in declared order: stable text first, so tasks of
  // one type share a prefix (§6 Minimal context). Never the first turn (that is the task).
  const parts = [i.prompt];
  for (const name of t.skills) {
    const text = Object.hasOwn(i.skills, name) ? i.skills[name] : undefined;
    if (text === undefined) throw new Error(`agent type ${t.name} declares skill ${name} but no text was given`);
    parts.push(text);
  }

  const fleet = offeredFleetTools(t, spec.task);
  const home_binds: HomeBind[] | undefined = t.home_binds?.length
    ? t.home_binds.map((b) => (b.writable ? { path: b.path, rw: true } : b.path))
    : undefined;

  const d: DelegateSpec = {
    kind: 'code',
    task: spec.firstTurn,
    profile: i.profile,
    worktree,
    commit: false,
    job_dir: jobDir,
    lease: i.lease,
    onToolCall: i.onToolCall,
    // D-P19(2): the fleet tools the type lists that the task's role allows; the rest of `tools` is pi's.
    result_tools: resultTools({ review: spec.task.fn === 'check', tools: fleet }),
    tools: builtinTools(t),
    system_append: parts.join('\n\n'),
    ro_binds: [exchangeDir],
    rw_binds: [artifactDir],
    spill_dir: artifactDir,
  };
  if (i.build !== undefined) {
    const { PATH: _path, ...env } = i.build.env;
    d.env = env;
    d.ro_binds = [...d.ro_binds!, ...i.build.ro];
    d.rw_binds = [...d.rw_binds!, ...i.build.rw];
  }
  if (home_binds) d.home_binds = home_binds;
  // D-P19(2): ESA's ask_parent is the listed fleet_ask; not listed, questions are off (ESA: 0 turns them off).
  if (!fleet.includes('fleet_ask')) d.max_questions = 0;
  else if (t.max_questions !== undefined) d.max_questions = t.max_questions;
  // shortcut: ESA has no per-job turn limit (BUILD-STATUS "Asks for ESA"), so a profile type's max_turns is not enforced; pass it once ESA takes one.
  if (t.max_turns !== undefined) log('warn', `esa: agent type ${t.name}'s max_turns (${t.max_turns}) is not enforced: ESA has no turn limit yet`, { task: spec.task.id });
  if (spec.handoff !== undefined) d.handoff = spec.handoff;
  return d;
}
