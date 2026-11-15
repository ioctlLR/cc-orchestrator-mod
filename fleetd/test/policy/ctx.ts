// Shared helpers for the 5a policy tests: the fixture tree, the agent types, CallContext
// and Approvals builders, and an fs-backed realpath independent of the code under test.
//
// Contract relied on (STEP-1-PLAN §2.5), plus these additions, which this file pins:
//
//   src/policy/evaluate.ts  exports evaluate and the types ToolCall, CallContext, Verdict,
//                           Approvals.
//   CallContext gains       home: string   the sandbox's $HOME; a home_binds path that is
//                           relative or starts with `~/` resolves against it. realpath runs
//                           on the host, so a bind is assumed to mount at the same path
//                           inside the sandbox (open until X7 fixes the mounts).
//   src/policy/classify.ts  exports classify and the type Classified.
//   src/policy/bash.ts      exports splitBash.
//   src/policy/keys.ts      exports scopeKeyOf, inputKeyOf.
//   src/policy/paths.ts     exports defaultRealpath(p), staticPrefix(pattern),
//                           matchExecutableConfig(relPath, entries) (see paths.test.ts).
//
// Rules pinned across the files (DESIGN.md and the plan are silent; simplest rule chosen):
//
//   P1  Path resolution follows the kernel: evaluate hands ctx.realpath the given path
//       (relative ones joined to the worktree, *not* lexically normalised), and realpath
//       resolves each symlink before applying a following `..`. A missing tail resolves
//       through its nearest existing ancestor; a dangling symlink resolves to its target.
//       A realpath that throws (a loop) is a deny.
//   P2  Checks run in this order: ctx.stopping; tool membership; kind-specific rules.
//       deny beats needs-human (an invariant, the git list, a path outside, all win over
//       grey entries, MCP and executable config).
//   P3  The fleet tools are a closed set per backend (classify.test.ts, DESIGN §10): on
//       'claude' fleet_handoff, fleet_ask, fleet_verdict, fleet_answer, fleet_escalate and
//       fleet_git_{log,diff,show,status}; on 'esa' fleet_handoff, fleet_escalate,
//       fleet_verdict, fleet_answer, ask_parent. D-P19(2): each is allowed only when the
//       type's `tools` lists it by bare name (ask_parent as fleet_ask), else denied "not
//       among this type's tools" (citations are 5b/5c's). Any other fleet_* name is unknown → deny. Any other MCP call
//       (`mcp__<server>__<tool>`) is a tool the classifier does not know (agent types get no MCP
//       servers: `mcp` removed 2026-11-15, owner). A tool the classifier does not know is denied
//       even if `tools` lists it.
//   P4  Approvals are consulted only for a would-be needs-human verdict of a writable type,
//       `granted` before `takeReplacement` (so a grant never spends a replacement). They
//       never turn a deny into an allow, and read-only types never consult them.
//   P5  Reads are allowed in the worktree, the exchange dir and the artifact dir only; a
//       home bind is not readable through file tools. Writes are allowed in the worktree
//       and the artifact dir; a write inside a *writable* home bind is needs-human; any
//       other home path is outside.
//   P6  Executable-config matching (G16) applies to the resolved path relative to the
//       worktree only (the artifact dir is never merged); case-sensitive. task.namedPaths
//       are worktree-relative and compared after resolution.
//   P7  The `.gitignore` invariant applies to the resolved path's basename anywhere; the
//       `.git` invariant to `<worktree>/.git` and everything under it.
//   P8  Grey entries (G12): `Bash:<prefix>` applies to both `Bash` and pi's `bash` and
//       matches when any segment starts word-wise with the prefix; a grey entry never
//       admits a tool the type cannot call (an MCP tool included); a bare name matches that tool. For a
//       Bash call, each segment matching a grey entry is its own ask key (program plus
//       first non-option word of *that* segment, G14): the call is allowed only when every
//       one is granted, else it is needs-human with the first ungranted segment's key, so
//       a grant of `npm test` cannot launder `npm test && npm publish`.
//   P9  A home-bind write's scopeKey is `<tool>:~/<bind path relative to home>` (both
//       `.cache/uv` and `~/.cache/uv` spell `~/.cache/uv`).
//   P10 (10a, DESIGN §6 Prose and guards) Every deny and needs-human verdict carries a `rule`, one of
//       evaluate.ts's RULES; an allow has none. assertLabelled is run on every verdict of the
//       evaluate and paths tests, so a new condition cannot go unlabeled under any call they make.

import assert from 'node:assert/strict';
import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentType, Backend } from '../../src/config/types.ts';
import * as evaluateModule from '../../src/policy/evaluate.ts';
import { DIAGNOSTICS as SRC_DIAGNOSTICS, type Approvals, type CallContext, type ToolCall, type Verdict } from '../../src/policy/evaluate.ts';
import { buildPolicyTree, type PolicyTree } from '../fixtures/policy/tree.ts';
import { tmpDir } from '../helpers/tmp.ts';

const here = dirname(fileURLToPath(import.meta.url));
const agentsDir = join(here, '../fixtures/policy/agents');

/** DESIGN §6's global diagnostics set (the one constant, src/policy/evaluate.ts). */
export const DIAGNOSTICS: string[] = [...SRC_DIAGNOSTICS];
/** The `executable_config` list of fixtures/config/basic/policy.json. */
export const EXECUTABLE_CONFIG = [
  '.claude/', '.mcp.json', 'CLAUDE.md', '.envrc', '.vscode/', '.cargo/config.toml', '.npmrc',
  'uv.toml', 'pnpm-workspace.yaml', '.esa/config.json', '.github/workflows/', '.husky/',
];

export const NOT_AMONG = /not among this type's tools/;
export const GIT_REASON = 'fleetd commits; the git dir is read-only';
export const STOP_REASON = 'stop and hand off now';

export type TypeName = 'implementer' | 'reviewer' | 'judge' | 'diag' | 'producer';   // producer: a Claude producer (D-P19(2))

export function agentType(name: TypeName): AgentType {
  return JSON.parse(readFileSync(join(agentsDir, `${name}.json`), 'utf8')) as AgentType;
}

export const backendOf = (t: AgentType): Backend => (t.model !== undefined ? 'claude' : 'esa');

let tree: PolicyTree | undefined;
/** One tree per test file, removed when the file's root test ends. */
export function policyTree(): PolicyTree {
  tree ??= buildPolicyTree(tmpDir('fleetd-policy-'));
  return tree;
}

/**
 * Kernel-order resolution of an absolute path: symlinks are followed component by
 * component before a later `..` applies; at the first missing component the rest is
 * appended lexically (nearest existing ancestor); a dangling link resolves to its target.
 */
export function fsRealpath(input: string): string {
  if (!input.startsWith('/')) throw new Error(`fsRealpath wants an absolute path: ${input}`);
  let todo = input.split('/').filter((c) => c !== '' && c !== '.');
  let cur: string[] = [];
  let missing = false;
  let hops = 0;
  const exists = (p: string): boolean => {
    try {
      lstatSync(p);
      return true;
    } catch {
      return false;
    }
  };
  while (todo.length > 0) {
    const c = todo.shift() as string;
    if (c === '..') {
      cur.pop();
      missing = !exists('/' + cur.join('/'));
      continue;
    }
    const next = '/' + [...cur, c].join('/');
    if (!missing) {
      let link = false;
      try {
        link = lstatSync(next).isSymbolicLink();
      } catch {
        missing = true;
      }
      if (link) {
        if (++hops > 40) throw Object.assign(new Error(`ELOOP: ${input}`), { code: 'ELOOP' });
        const target = readlinkSync(next);
        if (target.startsWith('/')) cur = [];
        todo = [...target.split('/').filter((x) => x !== '' && x !== '.'), ...todo];
        continue;
      }
    }
    cur.push(c);
  }
  return '/' + cur.join('/');
}

export interface CtxOptions {
  backend?: Backend;
  readOnly?: boolean;
  namedPaths?: string[];
  stopping?: boolean;
  taskId?: number;
  diagnosticsPrefixes?: string[];
  realpath?: (p: string) => string;
}

/** D-P19(1): readOnly is the type's read_only unless given; diagnostics only if declared. */
export function makeCtx(type: AgentType, o: CtxOptions = {}): CallContext {
  const t = policyTree();
  const backend = o.backend ?? backendOf(type);
  const ctx = {
    backend,
    type,
    readOnly: o.readOnly ?? type.read_only,
    task: {
      id: o.taskId ?? 7,
      worktree: t.worktree,
      exchangeDir: t.exchange,
      artifactDir: t.artifacts,
      namedPaths: o.namedPaths ?? [],
    },
    diagnosticsPrefixes: o.diagnosticsPrefixes ?? (type.diagnostics ? DIAGNOSTICS : []),
    executableConfig: EXECUTABLE_CONFIG,
    stopping: o.stopping ?? false,
    realpath: o.realpath ?? fsRealpath,
    home: t.home,
  };
  return ctx as CallContext;
}

/** Every id in RULES (a frozen array or object of ids). */
export const ruleIds = (): string[] => Object.values(evaluateModule.RULES as unknown as Record<string, string>);

/** P10: an allow has no rule; anything else has one of RULES. Returns the verdict. */
export function assertLabelled<V extends Verdict>(v: V): V {
  if (v.v === 'allow') assert.equal(Object.hasOwn(v, 'rule'), false, `an allow has no rule: ${JSON.stringify(v)}`);
  else assert.ok(ruleIds().includes(v.rule), `not one of RULES: ${JSON.stringify(v)}`);
  return v;
}

export const call = (tool: string, input: Record<string, unknown> = {}): ToolCall => ({ tool, input });

export interface FakeApprovals extends Approvals {
  grantedCalls: [string, string, string][];
  takeCalls: [number, string, string][];
  replacements: [number, string, string][];
}

/**
 * grants: [type, tool, scopeKey] triples, or 'all'. replacements: one-shot
 * [taskId, tool, inputKey] triples, removed when taken.
 */
export function fakeApprovals(
  o: { grants?: [string, string, string][] | 'all'; replacements?: [number, string, string][] } = {},
): FakeApprovals {
  const grants = o.grants ?? [];
  const a: FakeApprovals = {
    grantedCalls: [],
    takeCalls: [],
    replacements: [...(o.replacements ?? [])],
    granted(type, tool, scopeKey) {
      a.grantedCalls.push([type, tool, scopeKey]);
      return grants === 'all' || grants.some(([t, to, k]) => t === type && to === tool && k === scopeKey);
    },
    takeReplacement(taskId, tool, inputKey) {
      a.takeCalls.push([taskId, tool, inputKey]);
      const i = a.replacements.findIndex(([t, to, k]) => t === taskId && to === tool && k === inputKey);
      if (i < 0) return false;
      a.replacements.splice(i, 1);
      return true;
    },
  };
  return a;
}

/** Approvals that answer yes to everything and replace without end. */
export function yesApprovals(): FakeApprovals {
  const a = fakeApprovals({ grants: 'all' });
  a.takeReplacement = (taskId, tool, inputKey) => {
    a.takeCalls.push([taskId, tool, inputKey]);
    return true;
  };
  return a;
}
