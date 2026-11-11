// The pure policy evaluator (STEP-1-PLAN §2.5, §3 5a; DESIGN §6, §4a, §4 Bootstrap; G11–G14,
// G16, G17). The rules are pinned in test/policy/evaluate.test.ts, paths.test.ts and ctx.ts
// (P1–P9); the Bash gaps are listed in evaluate.test.ts's header and bash.ts's.
//
// evaluate(call, ctx, approvals) runs, in order (P2):
//   1. ctx.stopping: every call but fleet_handoff is denied, approvals untouched.
//   2. classify, then tool membership: fleet and ask tools, file tools and Bash must be in
//      type.tools (D-P19(2); ask_parent as fleet_ask); MCP is governed by type.mcp alone;
//      anything the classifier does not know is denied.
//   3. The kind's rules return a deny or a list of asks. Every deny condition of the call
//      is checked before any ask is returned, so a deny always beats needs-human.
//   4. A read-only type never asks: an ask is a deny there.
//   5. Approvals (P4): each ask must be granted (type, tool, scopeKey); if one is not, a
//      one-shot replacement for this exact input allows the call; otherwise needs-human
//      keyed on the first ungranted ask.
//
// Paths are joined to the worktree when relative (not normalised) and resolved with
// ctx.realpath (P1); a throw is a deny, and so is a path the tools would rewrite first
// (malformedPath). The roots in ctx.task are taken as canonical.
//
// 10a (DESIGN §6 Prose and guards): every deny and needs-human verdict carries a stable `rule` from RULES, one id per
// condition, never derived from the call. A read-only type's converted ask keeps the ask's rule. RULES also holds the
// ids of the gate's and the ESA backend's own denies, so one list names everything tool_calls.rule can hold.

import { basename, join, relative } from 'node:path';
import type { AgentType, Backend } from '../config/types.ts';
import type { TaskId } from '../domain.ts';
import { splitBash } from './bash.ts';
import { classify, fleetToolName, type Classified } from './classify.ts';
import { inputKeyOf, scopeKeyOf, segmentKey } from './keys.ts';
import { matchExecutableConfig, staticPrefix } from './paths.ts';

export interface ToolCall {
  tool: string;
  input: Record<string, unknown>;
}

export interface CallContext {
  backend: Backend;
  type: AgentType;
  /** D-P19(1): the type's read_only, on either backend. */
  readOnly: boolean;
  task: {
    id: TaskId;
    worktree: string;
    exchangeDir: string;
    artifactDir: string;
    /** Worktree-relative paths the card names (G16). */
    namedPaths: string[];
    /** The task's declared outputs (out_artifacts); a non-list one's `<o>.json` is never written by a file tool (3c, G527). */
    outArtifacts?: string[];
  };
  /** The global diagnostics set (§6), present only if the type declares diagnostics. */
  diagnosticsPrefixes: string[];
  /** policy.json's executable_config (§4 Bootstrap). */
  executableConfig: string[];
  /** A loop trigger hit: only fleet_handoff is allowed (§4 Loop detection). */
  stopping: boolean;
  /** Kernel-order resolution (P1); a throw is a deny. */
  realpath: (p: string) => string;
  /** The sandbox's $HOME; a relative or `~/` home_binds path resolves against it. */
  home: string;
}

/** Every rule id tool_calls.rule can hold (10a). Stable: firings are counted under them, so never rename one casually. */
export const RULES = Object.freeze([
  'stop.handoff-only', 'tool.not-among', 'call.malformed', 'path.none', 'path.malformed', 'path.unresolved',
  'read.outside', 'pattern.malformed', 'pattern.dotdot', 'write.read-only', 'write.exchange-dir', 'write.outside',
  'invariant.gitignore', 'invariant.git-dir', 'bash.not-string', 'bash.not-in-prefixes', 'bash.unparsable',
  'bash.read-only-diagnostics', 'git.denied', 'git.global-option', 'ask.mcp', 'ask.grey-tool', 'ask.home-bind',
  'ask.executable-config', 'ask.bash-unparsable', 'ask.bash-grey', 'gate.check-only', 'gate.citations',
  'gate.internal', 'gate.aborted', 'esa.withdrawn', 'esa.stale', 'esa.citations', 'esa.internal',
  'fleet.unknown-tool', 'claude.unknown-callback', 'claude.outcome-recorded', 'claude.stop', 'claude.internal',
  'gate.out-artifact', 'claude.write-in-flight', 'gate.revision-rung', 'gate.revision-notes', 'gate.send-back-target',
] as const);
export type RuleId = (typeof RULES)[number];
export type Verdict =
  | { v: 'allow' }
  | { v: 'deny'; rule: RuleId; reason: string }
  | { v: 'needs-human'; rule: RuleId; reason: string; scopeKey: string; inputKey: string };

export interface Approvals {
  /** Type grants and task-scope approvals. */
  granted(type: string, tool: string, scopeKey: string): boolean;
  /** One-shot (§6 Replacement): true consumes it. */
  takeReplacement(taskId: TaskId, tool: string, inputKey: string): boolean;
}

interface Ask {
  rule: RuleId;
  scopeKey: string;
  reason: string;
}
type Deny = { deny: string; rule: RuleId };
type Outcome = Deny | Ask[];

/** DESIGN §6's global diagnostics set: CallContext.diagnosticsPrefixes for a type that declares `diagnostics`. */
export const DIAGNOSTICS: readonly string[] = Object.freeze(['rocm-smi', 'nvidia-smi', 'df', 'free', 'ps', 'uptime']);

const STOP_REASON = 'stop and hand off now: only fleet_handoff is allowed';
const GIT_REASON = 'fleetd commits; the git dir is read-only';

const deny = (rule: RuleId, reason: string): Deny => ({ deny: reason, rule });
const isDeny = (o: Outcome): o is Deny => !Array.isArray(o);
const notAmong = (tool: string): Deny => deny('tool.not-among', `${tool} is not among this type's tools`);
const inside = (p: string, root: string): boolean => p === root || p.startsWith(root + '/');

export function evaluate(issued: ToolCall, ctx: CallContext, approvals: Approvals): Verdict {
  // G61, G433 (4d): every rule below reads the bare name. An unknown `mcp__fleet__` name on 'claude' has none: denied.
  const bare = fleetToolName(issued.tool, ctx.backend);
  if (bare === null) return { v: 'deny', rule: 'fleet.unknown-tool', reason: `${issued.tool} is not one of fleetd's tools` };
  const call: ToolCall = bare === issued.tool ? issued : { ...issued, tool: bare };
  if (ctx.stopping && call.tool !== 'fleet_handoff') return { v: 'deny', rule: 'stop.handoff-only', reason: STOP_REASON };
  const cls = classify(call, ctx.backend);
  const out = outcomeOf(call, cls, ctx);
  if (isDeny(out)) return { v: 'deny', rule: out.rule, reason: out.deny };
  if (out.length === 0) return { v: 'allow' };
  if (ctx.readOnly) return { v: 'deny', rule: out[0]!.rule, reason: `read-only types never ask: ${out[0]?.reason ?? ''}` };
  return decide(call, ctx, approvals, out);
}

function decide(call: ToolCall, ctx: CallContext, approvals: Approvals, asks: Ask[]): Verdict {
  const open = asks.find((a) => !approvals.granted(ctx.type.name, call.tool, a.scopeKey));
  if (open === undefined) return { v: 'allow' };
  const inputKey = inputKeyOf(call);
  if (approvals.takeReplacement(ctx.task.id, call.tool, inputKey)) return { v: 'allow' };
  return { v: 'needs-human', rule: open.rule, reason: open.reason, scopeKey: open.scopeKey, inputKey };
}

function outcomeOf(call: ToolCall, cls: Classified, ctx: CallContext): Outcome {
  switch (cls.kind) {
    case 'fleet':
    case 'ask':
      // D-P19(2): a fleet tool only when the type lists it; pi's ask_parent is the listed fleet_ask.
      return ctx.type.tools.includes(call.tool === 'ask_parent' ? 'fleet_ask' : call.tool) ? [] : notAmong(call.tool);
    case 'mcp':
      return mcpOutcome(call, cls, ctx);
    case 'other':
      return notAmong(call.tool);
  }
  if (!ctx.type.tools.includes(call.tool)) return notAmong(call.tool);
  const out = kindOutcome(call, cls, ctx);
  return isDeny(out) ? out : [...out, ...greyToolAsk(call, cls, ctx)];
}

function kindOutcome(call: ToolCall, cls: Classified, ctx: CallContext): Outcome {
  switch (cls.kind) {
    case 'file-read':
      return readOutcome(cls.paths, cls.patterns, ctx);
    case 'file-write':
      return writeOutcome(call.tool, cls.paths, ctx);
    case 'bash':
      return bashOutcome(call.input.command, ctx);
    case 'malformed':
      return deny('call.malformed', `malformed call: ${cls.reason}`);
    default:
      return notAmong(call.tool);
  }
}

function mcpOutcome(call: ToolCall, cls: Classified & { kind: 'mcp' }, ctx: CallContext): Outcome {
  const key = scopeKeyOf(call, cls);
  if (!ctx.type.mcp.includes(key)) return notAmong(call.tool);
  return [{ rule: 'ask.mcp',  scopeKey: key, reason: `MCP ${key} reaches past the sandbox` }];
}

/** A grey entry naming the tool itself greys every call of it (P8). */
function greyToolAsk(call: ToolCall, cls: Classified, ctx: CallContext): Ask[] {
  if (!(ctx.type.grey ?? []).includes(call.tool)) return [];
  return [{ rule: 'ask.grey-tool',  scopeKey: scopeKeyOf(call, cls), reason: `${call.tool} is grey for this type` }];
}

// ---------------------------------------------------------------------------------------
// Paths.

const absOf = (p: string, ctx: CallContext): string => (p.startsWith('/') ? p : `${ctx.task.worktree}/${p}`);

/**
 * Why a path or pattern is refused before resolution, if it is: the tools rewrite these
 * forms before opening (pi strips a leading `@`, expands `~`, converts `file://` URLs and
 * folds Unicode spaces; Claude Code trims and expands `~`), so the path checked would not
 * be the path opened. A NUL ends the path in the kernel.
 */
function malformedPath(p: string): string | undefined {
  if (p.includes('\0')) return 'holds a NUL';
  if (/^\s|\s$|[^\S ]|[\u180e\u200b]/u.test(p)) return 'has whitespace at an end or other than plain spaces';
  if (p.startsWith('~') || p.startsWith('@')) return 'starts with ~ or @';
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(p)) return 'starts with a URL scheme';
  return undefined;
}

function resolvePath(p: unknown, ctx: CallContext): string | Deny {
  if (typeof p !== 'string' || p === '') return deny('path.none', 'the call names no path');
  const bad = malformedPath(p);
  if (bad !== undefined) return deny('path.malformed', `malformed path ${JSON.stringify(p)}: ${bad}`);
  try {
    return ctx.realpath(absOf(p, ctx));
  } catch {
    return deny('path.unresolved', `${p} cannot be resolved`);
  }
}

function readable(real: string, ctx: CallContext): boolean {
  const { worktree, exchangeDir, artifactDir } = ctx.task;
  return [worktree, exchangeDir, artifactDir].some((root) => inside(real, root));
}

const outsideRead = (p: string): Deny => deny('read.outside', `${p} is outside the worktree, the exchange dir and the artifact dir`);

function readOutcome(paths: string[], patterns: string[], ctx: CallContext): Outcome {
  for (const p of paths) {
    const real = resolvePath(p, ctx);
    if (typeof real !== 'string') return real;
    if (!readable(real, ctx)) return outsideRead(p);
  }
  for (const pattern of patterns) {
    const d = patternDeny(pattern, paths[0] ?? '.', ctx);
    if (d) return d;
  }
  return [];
}

/** G17: the static prefix, resolved against the search path, must be readable; no `..` after it. */
function patternDeny(pattern: string, base: string, ctx: CallContext): Deny | undefined {
  const bad = malformedPath(pattern);
  if (bad !== undefined) return deny('pattern.malformed', `malformed pattern ${JSON.stringify(pattern)}: ${bad}`);
  const prefix = staticPrefix(pattern);
  if (pattern.slice(prefix.length).includes('..')) return deny('pattern.dotdot', `the pattern ${pattern} holds ..`);
  const at = prefix.startsWith('/') ? prefix : prefix === '' ? base : `${absOf(base, ctx)}/${prefix}`;
  const real = resolvePath(at, ctx);
  if (typeof real !== 'string') return real;
  return readable(real, ctx) ? undefined : outsideRead(pattern);
}

function writeOutcome(tool: string, paths: string[], ctx: CallContext): Outcome {
  const asks: Ask[] = [];
  for (const p of paths) {
    const out = writeOne(tool, p, ctx);
    if (isDeny(out)) return out;
    asks.push(...out);
  }
  return asks;
}

function writeOne(tool: string, p: string, ctx: CallContext): Outcome {
  const real = resolvePath(p, ctx);
  if (typeof real !== 'string') return real;
  const invariant = invariantDeny(real, ctx);
  if (invariant) return invariant;
  const out = outArtifactDeny(real, ctx);
  if (out) return out;
  if (ctx.readOnly) return readOnlyWrite(tool, real, ctx);
  const { worktree, exchangeDir, artifactDir } = ctx.task;
  if (inside(real, exchangeDir)) return deny('write.exchange-dir', `${p} is in the exchange dir, which is read-only`);
  if (inside(real, worktree)) return executableConfigAsk(tool, real, ctx);
  if (inside(real, artifactDir)) return [];
  const bind = writableBindOf(real, ctx);
  if (bind !== undefined) return [{ rule: 'ask.home-bind',  scopeKey: `${tool}:${bind}`, reason: `${p} is in the writable home bind ${bind}` }];
  return deny('write.outside', `${p} is outside the worktree and the artifact dir`);
}

/** The file-write tools a read-only type may use in its artifact dir, per backend (never MultiEdit or NotebookEdit). */
const ARTIFACT_WRITERS: Record<Backend, ReadonlySet<string>> = { claude: new Set(['Write', 'Edit']), esa: new Set(['write', 'edit']) };

/**
 * 3c (G471, G472, G515), D-P19(1): a read-only type of either backend holding its file-write tool (Write/Edit, pi's
 * write/edit) may write strictly inside its own task's artifact dir, judged on the resolved path; anything else is
 * write.read-only.
 */
function readOnlyWrite(tool: string, real: string, ctx: CallContext): Outcome {
  if (!ARTIFACT_WRITERS[ctx.backend].has(tool)) return deny('write.read-only', 'a read-only type writes no files');
  let dir: string;
  try {
    dir = ctx.realpath(ctx.task.artifactDir);   // compared resolved, as `real` is (a symlinked state dir still matches)
  } catch {
    return deny('write.read-only', 'a read-only type writes no files');
  }
  if (!real.startsWith(dir + '/')) return deny('write.read-only', 'a read-only type writes no files');
  return [];
}

/**
 * 3c, D-P19(5): a non-list output travels as the handoff's citations, so its `<o>.json` in the task's artifact dir is
 * refused at the write, for every type and backend (the gate's handoff check is the backstop for a file put there
 * another way, e.g. by bash).
 */
function outArtifactDeny(real: string, ctx: CallContext): Deny | undefined {
  const outs = (ctx.task.outArtifacts ?? []).filter((o) => !o.endsWith('[]'));
  if (outs.length === 0) return undefined;
  let dir: string;
  try {
    dir = ctx.realpath(ctx.task.artifactDir);   // compared resolved, as `real` is (a symlinked state dir still matches)
  } catch {
    return undefined;
  }
  const out = outs.find((o) => real === join(dir, `${o}.json`));
  if (out === undefined) return undefined;
  return deny('gate.out-artifact', `${out} is not a list output: it travels as your handoff's citations, so write no ${out}.json; `
    + `write a file such as ${out}.md and cite it`);
}

/** P7: fleetd's invariants (§4 Commits and snapshots), for every type and every card. */
function invariantDeny(real: string, ctx: CallContext): Deny | undefined {
  if (basename(real) === '.gitignore') return deny('invariant.gitignore', 'fleetd owns every .gitignore; a file tool may not write one');
  if (inside(real, join(ctx.task.worktree, '.git'))) return deny('invariant.git-dir', `${GIT_REASON}: no file tool writes under .git`);
  return undefined;
}

/** G16, P6: worktree paths only, compared after resolution with the card's named paths. */
function executableConfigAsk(tool: string, real: string, ctx: CallContext): Ask[] {
  const rel = relative(ctx.task.worktree, real);
  const entry = matchExecutableConfig(rel, ctx.executableConfig);
  if (entry === null || namedByCard(real, ctx)) return [];
  return [{ rule: 'ask.executable-config',  scopeKey: `${tool}:${entry}`, reason: `${rel} is executable config (${entry}) the card does not name` }];
}

function namedByCard(real: string, ctx: CallContext): boolean {
  return ctx.task.namedPaths.some((n) => resolvePath(n, ctx) === real);
}

/** The `~/`-spelled writable bind holding real, if any (P5, P9); a bind outside home is ignored. */
function writableBindOf(real: string, ctx: CallContext): string | undefined {
  for (const b of ctx.type.home_binds ?? []) {
    if (b.writable !== true) continue;
    const abs = b.path.startsWith('/') ? b.path : join(ctx.home, b.path.replace(/^~\//, ''));
    const rel = relative(ctx.home, abs);
    if (rel === '' || rel.startsWith('..')) continue;
    if (inside(real, join(ctx.home, rel))) return `~/${rel}`;
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------
// Bash.

function bashOutcome(command: unknown, ctx: CallContext): Outcome {
  if (typeof command !== 'string') return deny('bash.not-string', 'the Bash command is not a string');
  const split = splitBash(command);
  if (ctx.readOnly) return readOnlyBash(split, ctx);
  if ('unparsable' in split) return unparsableOutcome(command, split.unparsable, ctx);
  const segs = split.segments;
  const git = segs.map(gitDeny).find((d) => d !== undefined);
  if (git) return git;
  const unmatched = ctx.type.bash_prefixes === undefined ? undefined : segs.find((s) => !prefixAllowed(s, ctx));
  if (unmatched) return deny('bash.not-in-prefixes', `Bash: "${unmatched.join(' ')}" matches none of this type's bash_prefixes`);
  return greySegmentAsks(segs, ctx);
}

/**
 * Without bash_prefixes an unparsable command is allowed (G13), but a grey entry cannot be
 * matched in it, so a type with any `Bash:` grey entry asks, keyed on the whole command.
 */
function unparsableOutcome(command: string, why: string, ctx: CallContext): Outcome {
  if (ctx.type.bash_prefixes !== undefined) return deny('bash.unparsable', `Bash: the command cannot be read (${why})`);
  if (bashGreyPrefixes(ctx).length === 0) return [];
  return [{ rule: 'ask.bash-unparsable',  scopeKey: command.trim(), reason: `the command cannot be read (${why}), so its grey entries cannot be checked` }];
}

const bashGreyPrefixes = (ctx: CallContext): string[] =>
  (ctx.type.grey ?? []).filter((g) => g.startsWith('Bash:')).map((g) => g.slice('Bash:'.length));

/** Read-only types: Bash only when every segment is a diagnostics prefix (§6 Read-only types). */
function readOnlyBash(split: ReturnType<typeof splitBash>, ctx: CallContext): Outcome {
  if ('unparsable' in split) return deny('bash.unparsable', `Bash: the command cannot be read (${split.unparsable})`);
  const segs = split.segments;
  if (segs.length === 0) return deny('bash.read-only-diagnostics', 'Bash: a read-only type runs only the diagnostics set');
  const bad = segs.find((s) => !matchesAny(s, ctx.diagnosticsPrefixes));
  if (bad) return deny('bash.read-only-diagnostics', `Bash: a read-only type runs only the diagnostics set, not "${bad.join(' ')}"`);
  return greySegmentAsks(segs, ctx);
}

function prefixAllowed(argv: string[], ctx: CallContext): boolean {
  if (argv.length === 0) return false;
  if (argv[0] === 'cd') return true;
  return matchesAny(argv, ctx.type.bash_prefixes ?? []) || matchesAny(argv, ctx.diagnosticsPrefixes);
}

const words = (prefix: string): string[] => prefix.trim().split(/\s+/).filter((w) => w !== '');

/** Word-wise: argv starts with every word of prefix. */
function startsWith(argv: string[], prefix: string): boolean {
  const ws = words(prefix);
  return ws.length > 0 && ws.every((w, i) => argv[i] === w);
}

const matchesAny = (argv: string[], prefixes: string[]): boolean => prefixes.some((p) => startsWith(argv, p));

/** P8, G14: each segment matching a `Bash:<prefix>` grey entry is its own ask. */
function greySegmentAsks(segs: string[][], ctx: CallContext): Ask[] {
  const prefixes = bashGreyPrefixes(ctx);
  const asks = new Map<string, Ask>();
  for (const s of segs) {
    if (!matchesAny(s, prefixes)) continue;
    const key = segmentKey(s);
    if (!asks.has(key)) asks.set(key, { rule: 'ask.bash-grey', scopeKey: key, reason: `"${s.join(' ')}" is grey for this type` });
  }
  return [...asks.values()];
}

// ---------------------------------------------------------------------------------------
// The git deny list (§6 Bash policy, G13).

/** Subcommands denied in every form. */
const GIT_DENIED = new Set([
  'config', 'commit', 'update-ref', 'push', 'remote', 'reset', 'tag', 'merge', 'rebase', 'cherry-pick',
  'revert', 'am', 'stash', 'fetch', 'pull', 'gc', 'prune', 'worktree', 'notes', 'replace', 'symbolic-ref',
  'filter-branch',
]);
/** Global options taking a value, as `--opt value` or `--opt=value` (`-C` and `-c` separate only). */
const GIT_VALUE_OPTS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix', '--attr-source']);
const GIT_FLAG_OPTS = new Set([
  '-p', '--paginate', '-P', '--no-pager', '--bare', '--no-replace-objects', '--literal-pathspecs', '--glob-pathspecs',
  '--noglob-pathspecs', '--icase-pathspecs', '--no-optional-locks', '--no-lazy-fetch', '--no-advice', '--exec-path',
  '--html-path', '--man-path', '--info-path', '--version', '-v', '--help', '-h',
]);
/** Config keys that can make a harmless-looking subcommand run a denied one. */
const GIT_RISKY_KEYS = ['alias.', 'include.', 'includeif.', 'help.autocorrect', 'core.fsmonitor', 'core.hookspath', 'core.sshcommand'];

const gitDenyOf = (what: string): Deny => deny('git.denied', `${GIT_REASON}: ${what} is denied`);

/** The deny for one segment, if its program is git and it runs a listed subcommand. */
function gitDeny(argv: string[]): Deny | undefined {
  const prog = basename(argv[0] ?? '');
  if (prog.startsWith('git-')) return gitSubcommandDeny(prog.slice('git-'.length), argv.slice(1));
  if (prog !== 'git') return undefined;
  let i = 1;
  for (; i < argv.length; i++) {
    const w = argv[i] as string;
    if (!w.startsWith('-')) break;
    const eq = w.indexOf('=');
    const name = w.startsWith('--') && eq > 0 ? w.slice(0, eq) : w;
    if (GIT_FLAG_OPTS.has(name)) continue;
    if (!GIT_VALUE_OPTS.has(name)) return deny('git.global-option', `git: the global option ${w} is not recognised, so the subcommand cannot be found`);
    const value = name === w ? argv[++i] ?? '' : w.slice(eq + 1);
    if ((name === '-c' || name === '--config-env') && riskyKey(value)) return gitDenyOf(`git ${name} ${value}`);
  }
  const sub = argv[i];
  return sub === undefined ? undefined : gitSubcommandDeny(sub, argv.slice(i + 1));
}

const riskyKey = (kv: string): boolean => GIT_RISKY_KEYS.some((k) => kv.toLowerCase().startsWith(k));

/**
 * Per subcommand that only some forms deny: the denied short letters, the short options
 * taking a glued or following value (the cluster ends there), the denied long options and
 * the allowed long options a denied one's abbreviation could be mistaken for.
 */
interface OptRule { shorts: string; valueShorts: string; longs: string[]; allowedLongs: string[] }
const GIT_OPT_RULES: Record<string, OptRule> = {
  branch: { shorts: 'fD', valueShorts: 'u', longs: ['force'], allowedLongs: [] },
  checkout: { shorts: 'bB', valueShorts: '', longs: ['orphan'], allowedLongs: [] },
  switch: { shorts: 'cC', valueShorts: '', longs: ['create', 'force-create', 'orphan'], allowedLongs: ['force'] },
};

function gitSubcommandDeny(sub: string, args: string[]): Deny | undefined {
  if (GIT_DENIED.has(sub)) return gitDenyOf(`git ${sub}`);
  const rule = Object.hasOwn(GIT_OPT_RULES, sub) ? GIT_OPT_RULES[sub] : undefined;
  if (rule === undefined) return undefined;
  const hit = optionsBefore(args).find((o) => shortHits(o, rule) || longHits(o, rule));
  return hit === undefined ? undefined : gitDenyOf(`git ${sub} ${hit}`);
}

/** The option words before `--`. */
function optionsBefore(args: string[]): string[] {
  const end = args.indexOf('--');
  return (end < 0 ? args : args.slice(0, end)).filter((a) => a.startsWith('-') && a !== '-');
}

/** A short-option cluster (`-df`, `-bnew-1`) holding a denied letter before any value-taking one. */
function shortHits(o: string, rule: OptRule): boolean {
  if (o.startsWith('--')) return false;
  for (const c of o.slice(1)) {
    if (rule.shorts.includes(c)) return true;
    if (rule.valueShorts.includes(c) || !/[A-Za-z]/.test(c)) return false;
  }
  return false;
}

/** A long option naming a denied one, abbreviated as git's parse-options allows; an exact allowed name wins. */
function longHits(o: string, rule: OptRule): boolean {
  if (!o.startsWith('--')) return false;
  const name = o.slice(2).split('=')[0] ?? '';
  if (rule.allowedLongs.includes(name)) return false;
  return name.length >= 2 && rule.longs.some((l) => l.startsWith(name));
}

