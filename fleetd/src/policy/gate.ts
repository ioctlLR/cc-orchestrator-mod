// The policy gate: the stateful layer over the pure evaluator (STEP-1-PLAN §2.5 PolicyGate, §3
// 5c; DESIGN §6 Grey zone, Approval scope, Who answers, Replacement, §3 Accounts, §4a Out, §4 Loop
// detection, §9; G11, G14, G19, G26, G29; ESA R12). The rules are pinned in the header of
// test/policy/gate.test.ts.
//
// check() is the one entry both backends call. It evaluates the call (stopping forced once the
// attempt's error streak tripped), validates the citations of the fleet result tools, and on a
// needs-human verdict creates one ask, emits `parked`, and holds the call until approve, deny or
// the call's AbortSignal settles it. Every check writes one tool_calls row when it settles, with the
// engine's call id when the caller gives one (opts.callId, 5b, G211): a parallel batch settles in any
// order, so the recorder finds each call's row by (attempt, call_id), never by order.
//
// Failure rules: check never throws or rejects (an internal failure is a deny, with a best-effort gate.internal row
// carrying the call id; the row is written once, never on top of a committed one). Settling a held
// call is one store.tx (the ask's state, any approval or grant, the tool_calls row); only after it
// commits is the call forgotten, unparked and resolved. If the tx throws, the call still settles,
// as a deny, and its ask is withdrawn; approve and deny then rethrow, the abort listener never does.
//
// G270 (7a): the tree dep may be async and gets the call; it is awaited only for a result tool the evaluator
// allowed (no tree is written for any other call), and a tree that rejects is a deny, recorded.
//
// G204 (5a, W1 in test/esa/handoff-write.test.ts): before the evaluator, a write or edit of exactly the ref's
// handoffFile (an ESA job's own <esaState>/jobs/<job>/handoff.md) is allowed with no ask, stopping or not.
//
// 10a (DESIGN §6 Prose and guards): tool_calls.rule holds an evaluator deny's rule, a held call's ask rule however it
// settles (an approval beside verdict 'allow'), the gate's own gate.* ids, and null for an allow with no ask.
//
// 4d (G61, G433): on 'claude' the mod's tools arrive as `mcp__fleet__<name>`; check maps the name once (fleetToolName)
// and every reader after it (the evaluator, RESULT_TOOLS, roleRefusal, stopping, the tree, the row) sees the bare
// name. An `mcp__fleet__` name outside the closed claude set is denied `fleet.unknown-tool` under the name as issued.
// Nothing is stripped on 'esa'.
//
// 3c (G471, G475, G527; test/policy/gate-out-artifact.test.ts): after a done fleet_handoff's citations pass, its task's
// declared outputs are checked in the writer's artifact dir (#outArtifacts), a failure denied gate.out-artifact.
//
// 3h (test/templates/delta-emit.test.ts D-G1–D-G3, R-G1): in a revision round the decompose's list output is delta.json,
// checked with checkDelta and deltaRefusal; a spec-revision's `revised` (G484, amended) must cite a file of the reviser's
// own artifact dir, required on a requirements change and checked when present on a clarification.
//
// The streak lives in memory per attempts row; whoever ends an attempt calls attemptEnded(attempt)
// to drop it. The gate starts no timers (the daemon runs sweep once at start) and never writes tasks.state.
//
// 4b (DESIGN §6 Who answers): an ask raises its issue in the transaction that creates it, so its Web Push goes out at
// once; there is no ask age any more (policy.json's ask_issue_after_ms is retired).

import { lstatSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import type { FleetConfig, TemplateDef } from '../config/types.ts';
import type { AccountName, AttemptFailure, CitationGroup, TaskId } from '../domain.ts';
import type { AskRow, AskScope, NewAsk } from '../store/asks.ts';
import { BOOTSTRAP_TOOL } from '../runners/bootstrap/policy.ts';
import type { Store } from '../store/store.ts';
import type { TaskRow } from '../store/tasks.ts';
import { ARTIFACT_NAME, readJsonFile } from '../ports/artifacts.ts';
import { DEFECTS, revisionCards } from '../templates/artifacts.ts';
import { checkCards, checkDefects, checkDelta, REASON_MAX } from '../templates/cards.ts';
import { deltaRefusal, dismissRefusal, leavesSome } from '../templates/delta.ts';
import { ESCALATION_NODE, notesText, partialDismissRefusal } from '../templates/ladder.ts';
import { returnRefusal, specChangeCheck, type RevisionRecord } from '../templates/routing.ts';
import type { Clock } from '../util/clock.ts';
import { log } from '../util/log.ts';
import type { CitationValidator, TreeView } from './citations.ts';
import { fleetToolName, roleRefusal } from './classify.ts';
import { evaluate, type Approvals, type CallContext, type RuleId, type ToolCall } from './evaluate.ts';

export interface AttemptRef {
  task: TaskId;
  /** The attempts row id (what tool_calls.attempt and asks.attempt hold), not n. */
  attempt: number;
  ctx: CallContext;
  /**
   * G204: the calling ESA job's own handoff file (<esaState>/jobs/<job>/handoff.md), which ESA's stop and relay
   * prompts ask the worker to write. write and edit of exactly that file are allowed; nothing else under ESA's
   * state dir is (the write rule denies it as outside the worktree and the artifact dir).
   */
  handoffFile?: string;
}

/**
 * The engine events the gate emits, a subset of the engine's EngineEvent. The dep is typed by
 * this subset rather than Pick<TemplateEngine, 'handle'> so 5c does not import 4c's engine;
 * TemplateEngine satisfies it.
 */
export type GateEvent =
  | { kind: 'parked'; task: TaskId; ask: number }
  | { kind: 'unparked'; task: TaskId; ask: number }
  | { kind: 'attempt-failed'; task: TaskId; failure: AttemptFailure }
  | { kind: 'outage'; task: TaskId; reason?: string };

export interface GateDeps {
  store: Store;
  config: () => FleetConfig;
  clock: Clock;
  engine: { handle(ev: GateEvent): Promise<void> };
  citations: CitationValidator;
  /**
   * The tree fleetd writes at the call (§4a Out; main.ts passes git/tree-view.ts's gateTree). G270: it may be
   * async; it is asked only for a result tool the evaluator allowed, and one that rejects is a deny.
   */
  tree: (ref: AttemptRef, call: ToolCall) => TreeView | Promise<TreeView>;
}

export type CheckResult = { allow: true; pinned?: CitationGroup[] } | { allow: false; rule?: RuleId; reason: string };

export interface CallResult { tool: string; isError: boolean; denied: boolean }

export type GateErrorCode = 'not_found' | 'conflict' | 'forbidden';

export class GateError extends Error {
  readonly code: GateErrorCode;
  constructor(code: GateErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** The tools whose citations are validated at the check (§4a Out). */
const RESULT_TOOLS = new Set(['fleet_handoff', 'fleet_ask', 'fleet_verdict', 'fleet_answer', 'fleet_escalate', 'ask_parent']);
const SPEC_CHANGE_NOTES = 'here a spec-revision says the spec change does not keep the person\'s requirements and done criteria: notes { "kind": "reqs-change", "text": ... } naming the requirement or done criterion; the person then re-approves';
const REVISION_RUNG = 'spec-revision is decided only on a rung deciding an escalation; here, escalate with notes saying what is wrong in the card or spec';
const REVISION_NOTES = 'a spec-revision\'s notes are { "kind": "reqs-change", "text": ... } when the person\'s requirements or done criteria change (the person re-approves), { "kind": "spec-change", "text": ... } when the spec changes but they do not, or { "kind": "clarification", "text": ... } when it only clarifies';

const ABORTED = 'the call was aborted; its ask is withdrawn';
const ABORTED_BEFORE = 'the call was aborted before it could be asked';
const INTERNAL = 'fleetd could not decide or record this call; it is denied';
const ABORTED_TREE = 'the call was aborted while its tree was written';
/** The tree for a result call with no citation groups: the validator reads nothing from it. */
const NO_GROUPS_TREE: TreeView = { rev: '', lineCount: () => null, blob: () => null, blobAt: () => null };

/** A call waiting on a person. */
interface HeldCall {
  ref: AttemptRef;
  call: ToolCall;
  callId: string | undefined;
  rule: RuleId;
  signal: AbortSignal;
  onAbort: () => void;
  resolve: (r: CheckResult) => void;
}

interface Streak { count: number; tripped: boolean }

export class PolicyGate {
  readonly #deps: GateDeps;
  /** Held calls by ask id. */
  readonly #held = new Map<number, HeldCall>();
  /** Error streaks by attempts row id. */
  readonly #streaks = new Map<number, Streak>();

  constructor(deps: GateDeps) {
    this.#deps = deps;
  }

  check(ref: AttemptRef, call: ToolCall, opts: { signal: AbortSignal; callId?: string }): Promise<CheckResult> {
    try {
      return this.#check(ref, call, opts.signal, opts.callId);
    } catch (err) {
      log('error', 'policy gate: check failed; denying', { task: ref.task, attempt: ref.attempt, tool: call.tool, err });
      return Promise.resolve(this.#internalDeny(ref, call, opts.callId));
    }
  }

  /** The error streak (§6, §4 Loop detection): counted per attempt from reported results only. */
  recordResult(ref: AttemptRef, r: CallResult): void {
    const s = this.#streaks.get(ref.attempt) ?? { count: 0, tripped: false };
    this.#streaks.set(ref.attempt, s);
    s.count = r.isError || r.denied ? s.count + 1 : 0;
    if (s.tripped || s.count < this.#deps.config().loops.error_streak) return;
    s.tripped = true;
    this.#emit({ kind: 'attempt-failed', task: ref.task, failure: 'loop' });
  }

  /** The attempt ended: drop its streak. A replacement session of the same attempt keeps it. */
  attemptEnded(attempt: number): void {
    this.#streaks.delete(attempt);
  }

  approve(askId: number, scope: AskScope, by: AccountName): void {
    const ask = this.#answerable(askId, by);
    // G50: a bootstrap ask approves packages for this task, never for an agent type.
    if (ask.tool === BOOTSTRAP_TOOL && scope === 'type') throw new GateError('conflict', `ask ${askId} is a bootstrap ask: approve it once or for the task`);
    const held = this.#held.get(askId);
    const { store } = this.#deps;
    const write = (): void => {
      store.asks.answer(askId, { state: 'approved', scope, by });
      const a = { ask: askId, task: ask.task, attempt: ask.attempt, tool: ask.tool, scope_key: ask.scope_key, input_key: ask.input_key };
      if (scope === 'task') store.approvals.addTask(a);
      if (scope === 'type') {
        store.grants.add({ agent_type: this.#agentType(ask, held), tool: ask.tool, scope_key: ask.scope_key, ask: askId, by });
      }
      // No live check waits (fleetd restarted): the attempt's replacement session may make this
      // call once (G29). A task or type scope already covers it, and a revoke must stop it.
      if (held === undefined && scope === 'once' && ask.attempt !== null) {
        store.approvals.addReplacement({ ...a, attempt: ask.attempt });
      }
    };
    if (held === undefined) {
      store.tx(write);
      this.#replaceParked(ask, `ask ${askId} (${ask.tool}: ${ask.scope_key}) was approved (${scope}); make that call again`);
    } else this.#release(askId, held, { allow: true }, 'allow', write);
  }

  deny(askId: number, reason: string, by: AccountName): void {
    const ask = this.#answerable(askId, by);
    const write = (): void => this.#deps.store.asks.answer(askId, { state: 'denied', by, deny_reason: reason });
    const held = this.#held.get(askId);
    if (held === undefined) {
      this.#deps.store.tx(write);
      this.#replaceParked(ask, `ask ${askId} (${ask.tool}: ${ask.scope_key}) was denied: ${reason}`);
    } else this.#release(askId, held, { allow: false, rule: held.rule, reason }, 'deny', write);
  }

  /**
   * D-P19(6), DESIGN §6 Replacement: an ask answered with no call held (its session ended, e.g. a fleetd restart) on a
   * task still parked on it: the answer joins the attempt's handoff and the task is requeued (no attempt used), so its
   * replacement starts from the handoff with the answer recorded (an approval allows the one call, G29).
   */
  #replaceParked(ask: { task: TaskId; attempt: number | null }, note: string): void {
    const { store } = this.#deps;
    if (ask.attempt === null || store.tasks.get(ask.task)?.state !== 'needs-approval') return;
    const row = store.attempts.get(ask.attempt);
    if (row?.state !== 'running') return;
    store.attempts.setHandoff(row.id, appendNote(row.handoff, note));
    this.#emit({ kind: 'outage', task: ask.task, reason: 'its ask was answered after its session ended' });
  }

  /** An ask no tool call waits on (G423: the bootstrap's), with its issue, in one transaction; approve and deny
   * answer it as any ask whose call is not held. Returns its id. */
  raiseAsk(a: NewAsk): number {
    const { store } = this.#deps;
    const task = this.#task(a.task);
    return store.tx(() => {
      const id = store.asks.create(a);
      this.#raiseIssue(store.asks.get(id)!, task);
      return id;
    });
  }

  /**
   * Run once at fleetd's start (4b): a pending ask with no issue (one a fleetd before 4b left, which raised them only
   * after an age) raises it now. Every ask since raises its issue as it is created (#hold).
   */
  sweep(): void {
    const { store } = this.#deps;
    for (const ask of store.asks.withoutIssue()) {
      const task = store.tasks.get(ask.task);
      if (task === undefined) continue;
      store.tx(() => this.#raiseIssue(ask, task));
    }
  }

  /** The ask's event on its top-level pipeline's issue for routed_to (§6 Who answers, §9); its push follows the commit. */
  #raiseIssue(ask: AskRow, task: TaskRow): void {
    const { store } = this.#deps;
    store.issues.raise({
      account: ask.routed_to ?? this.#routeOf(task),
      kind: 'ask',
      root: this.#topRoot(task),
      title: `Approval waiting: ${ask.tool} ${ask.scope_key}`,
      text: `ask ${ask.id} (${task.node}): ${ask.tool} ${ask.scope_key}${ask.reason !== null ? `: ${ask.reason}` : ''}`,
    });
    store.asks.markIssueRaised(ask.id, this.#deps.clock.now());
  }

  // -------------------------------------------------------------------------------------
  // check's parts.

  #check(ref: AttemptRef, issued: ToolCall, signal: AbortSignal, callId: string | undefined): Promise<CheckResult> {
    // G61, G433 (4d): map the name once; everything below reads the bare name. An unknown `mcp__fleet__` name on
    // 'claude' has none: denied and recorded as issued, before the evaluator (so never an ask), stopping or not.
    const bare = fleetToolName(issued.tool, ref.ctx.backend);
    if (bare === null) {
      return Promise.resolve(this.#record(ref, issued, callId,
        { allow: false, rule: 'fleet.unknown-tool', reason: `${issued.tool} is not one of fleetd's tools` }));
    }
    const call: ToolCall = bare === issued.tool ? issued : { ...issued, tool: bare };
    if (this.#ownHandoffWrite(ref, call)) return Promise.resolve(this.#record(ref, call, callId, { allow: true }));
    const ctx: CallContext = { ...ref.ctx, stopping: ref.ctx.stopping || this.#tripped(ref.attempt) };
    const v = evaluate(call, ctx, this.#approvals(ref));
    if (v.v === 'deny') return Promise.resolve(this.#record(ref, call, callId, { allow: false, rule: v.rule, reason: v.reason }));
    if (v.v === 'allow') {
      if (!RESULT_TOOLS.has(call.tool)) return Promise.resolve(this.#record(ref, call, callId, { allow: true }));
      return this.#resultTool(ref, call, signal).then(
        (r) => (r === 'aborted'
          ? this.#record(ref, call, callId, { allow: false, rule: 'gate.aborted', reason: ABORTED_TREE }, 'withdrawn')
          : this.#record(ref, call, callId, r)),
        (err: unknown) => {
          log('error', 'policy gate: result-tool check failed; denying', { task: ref.task, attempt: ref.attempt, tool: call.tool, err });
          return this.#record(ref, call, callId, { allow: false, rule: 'gate.internal', reason: INTERNAL });
        },
      ).catch((err: unknown) => {
        // The tool_calls row could not be written: still a deny, never a rejection.
        log('error', 'policy gate: recording a result-tool call failed; denying', { task: ref.task, attempt: ref.attempt, tool: call.tool, err });
        return this.#internalDeny(ref, call, callId);
      });
    }
    if (signal.aborted) return Promise.resolve(this.#record(ref, call, callId, { allow: false, rule: v.rule, reason: ABORTED_BEFORE }, 'withdrawn'));
    return this.#hold(ref, call, callId, v, signal);
  }

  /**
   * G204: a write or edit of exactly the job's own handoff file, by a type that has that tool (read-only or not). Checked
   * before the evaluator, so it holds while the attempt is stopping too: the note is what a stop asks for (§4 Loop
   * detection). The path must be absolute and resolve (ctx.realpath) to the file's dir's resolution joined with its
   * name, so a link planted at handoff.md (the job dir is bound writable into ESA's sandbox) resolves elsewhere and
   * is not allowed through, nor a handoff.md with more than one hard link; anything else, a resolution failure
   * included, goes to the evaluator.
   */
  #ownHandoffWrite(ref: AttemptRef, call: ToolCall): boolean {
    const file = ref.handoffFile;
    if (file === undefined || (call.tool !== 'write' && call.tool !== 'edit')) return false;
    const { ctx } = ref;
    // D-P19(1): a read-only type writes its note too: handoff.md is ESA's job file, never the worktree.
    if (ctx.backend !== 'esa' || !ctx.type.tools.includes(call.tool)) return false;
    const p = call.input.path;
    if (typeof p !== 'string' || !p.startsWith('/') || p.includes('\0')) return false;
    try {
      const own = join(ctx.realpath(dirname(file)), basename(file));
      if (ctx.realpath(p) !== own) return false;
      // A hard link planted at handoff.md would let the write reach another file: refused.
      try {
        if (lstatSync(own).nlink > 1) return false;
      } catch { /* not there yet: written fresh */ }
      return true;
    } catch {
      return false;
    }
  }

  /** The node ids a send-back from this task may name: an escalation rung's, the escalated task's template nodes; a check's, its send_back. */
  #sendBackTargets(task: TaskRow): string[] | undefined {
    const { store } = this.#deps;
    const nodesOf = (root: TaskId) => (store.pipelines.get(root)?.template_def as { nodes?: { id: string; send_back?: string[] }[] } | undefined)?.nodes;
    if (task.node === ESCALATION_NODE) {
      const id = (task.trigger as { escalation?: unknown } | null)?.escalation;
      const esc = typeof id === 'number' ? store.escalations.get(id) : undefined;
      const e = esc === undefined ? undefined : store.tasks.get(esc.task);
      if (e === undefined) return undefined;
      // As ladder.ts resolveSendBack: a refused delta goes back to its own node; a failed effect or a root has none.
      const trig = esc!.trigger as { kind?: string; op?: { op?: string } } | null;
      if (trig?.kind === 'effect') return trig.op?.op === 'deliver-delta' ? [e.node] : [];
      if (e.id === e.root) return [];
      return nodesOf(e.root)?.map((n) => n.id);
    }
    const node = nodesOf(task.root)?.find((n) => n.id === task.node);
    return node === undefined ? undefined : node.send_back ?? [];
  }

  /** Type grants (read per call, so a revoke is at once) and this task's and attempt's approvals; ref is the one source of ids. */
  #approvals(ref: AttemptRef): Approvals {
    const { store } = this.#deps;
    return {
      granted: (type, tool, scopeKey) =>
        store.grants.active(type).some((g) => g.tool === tool && g.scope_key === scopeKey)
        || store.approvals.hasTask(ref.task, tool, scopeKey),
      takeReplacement: (_task, tool, inputKey) => store.approvals.takeReplacement(ref.task, ref.attempt, tool, inputKey),
    };
  }

  /** D-P7: whether the task is the judge check confirming a spec change (routing.ts specChangeCheck over the stored records). */
  #specChangeCheck(task: TaskRow): boolean {
    const rev = (this.#deps.store.tasks.get(task.root)?.notes as { revision?: RevisionRecord } | null)?.revision;
    const def = this.#deps.store.pipelines.get(task.root)?.template_def as TemplateDef | undefined;
    return def !== undefined && Array.isArray(def.nodes) && specChangeCheck(rev, def, task.node);
  }

  /** Why this rung's dismiss-defects verdict cannot be routed, or null (delta.ts dismissRefusal over the stored records). */
  #dismissRefusal(task: TaskRow, notes: unknown, labels: unknown): string | null {
    if (task.node !== ESCALATION_NODE) return 'dismiss-defects is decided only on an escalation rung; here, escalate with notes saying why the kept defects should be dismissed';
    const link = task.trigger as { escalation?: unknown } | null;
    const esc = typeof link?.escalation === 'number' ? this.#deps.store.escalations.get(link.escalation) : undefined;
    const e = esc === undefined ? undefined : this.#deps.store.tasks.get(esc.task);
    if (esc === undefined || e === undefined) return 'this rung has no escalation record';
    const rev = (this.#deps.store.tasks.get(e.root)?.notes as { revision?: RevisionRecord } | null)?.revision;
    const why = dismissRefusal(rev, esc.rung, notesText(notes as string | { text: string } | undefined), labels);
    // Some of them: the escalated task is retried, as the rung's accept would; the engine throws where that cannot be.
    return why ?? (leavesSome(rev, labels) ? partialDismissRefusal(esc.trigger, e.state, e.id) : null);
  }

  /**
   * An allowed result tool: its citations are validated here (§4a Out, G19, G26) against the tree written at
   * the call (G270: awaited; asked for only once the check-node rule passed). Rejects on an internal failure.
   */
  async #resultTool(ref: AttemptRef, call: ToolCall, signal: AbortSignal): Promise<CheckResult | 'aborted'> {
    const task = this.#task(ref.task);
    // G19, D-P19(2): only the ending the engine routes for this task's performer (classify.ts roleRefusal).
    const refused = roleRefusal(call.tool, task);
    if (refused !== undefined) return { allow: false, rule: 'gate.check-only', reason: refused };
    // D-P7: the engine throws on a returned handoff where nobody's requirements are read, after the call was allowed.
    if (call.tool === 'fleet_handoff' && call.input.outcome === 'returned') {
      const p = this.#deps.store.pipelines.get(task.root);
      const why = p === undefined ? 'this task has no pipeline' : returnRefusal(p.template_def as TemplateDef, task.node, p.parent_task);
      if (why !== null) return { allow: false, rule: 'gate.returned', reason: why };
    }
    // 3k: the engine throws on a spec-revision anywhere but an escalation rung, and reads string notes as a
    // clarification (routing.ts, delta.ts planRevision), both after the call was allowed; so deny them in-turn.
    if (call.tool === 'fleet_verdict' && call.input.decision === 'spec-revision' && this.#specChangeCheck(task)) {
      // D-P7 (owner, 2026-11-15): the judge confirming a spec change answers "the requirements change" this way only.
      const n = call.input.notes as { kind?: unknown } | undefined;
      if (typeof n !== 'object' || n === null || n.kind !== 'reqs-change') return { allow: false, rule: 'gate.revision-notes', reason: SPEC_CHANGE_NOTES };
    } else if (call.tool === 'fleet_verdict' && call.input.decision === 'spec-revision') {
      if (task.node !== ESCALATION_NODE) return { allow: false, rule: 'gate.revision-rung', reason: REVISION_RUNG };
      const n = call.input.notes as { kind?: unknown } | undefined;
      if (typeof n !== 'object' || n === null || (n.kind !== 'reqs-change' && n.kind !== 'spec-change' && n.kind !== 'clarification')) {
        return { allow: false, rule: 'gate.revision-notes', reason: REVISION_NOTES };
      }
      const why = revisedError(call.input.revised, n.kind, ref.ctx.task.artifactDir);
      if (why !== undefined) return { allow: false, rule: 'gate.citations', reason: why };
    }
    // G81 (owner, 2026-11-15): the engine throws on a dismissal it cannot route, after the call was allowed, and the verdict
    // is lost; so deny it in-turn with delta.ts dismissRefusal's reason.
    if (call.tool === 'fleet_verdict' && call.input.decision === 'dismiss-defects') {
      const why = this.#dismissRefusal(task, call.input.notes, call.input.defects);
      if (why !== null) return { allow: false, rule: 'gate.dismiss-defects', reason: why };
    }
    // The engine throws on a send-back target that is not a node it can send back to, after the call was allowed, and the
    // verdict is lost (2026-11-08: Fable named "task 13"); so deny it in-turn, naming the node ids that are valid.
    if (call.tool === 'fleet_verdict' && call.input.decision === 'send-back') {
      const allowed = this.#sendBackTargets(task);
      const target = call.input.target;
      const omitted = target === undefined && task.node !== ESCALATION_NODE && allowed?.length === 1;
      if (allowed !== undefined && !omitted && (typeof target !== 'string' || !allowed.includes(target))) {
        return { allow: false, rule: 'gate.send-back-target', reason: allowed.length === 0
          ? 'this node has no send-back target; accept or escalate instead'
          : `target must be a node id of the template, one of: ${allowed.join(', ')} (not a task id)` };
      }
    }
    const groups = (call.input.citations ?? []) as CitationGroup[];
    const revised = call.tool === 'fleet_verdict' && Array.isArray(call.input.revised) ? call.input.revised as CitationGroup[] : [];
    // No citation groups: nothing to look up, so no tree is written for the call.
    const empty = Array.isArray(groups) && groups.length === 0 && revised.length === 0;
    const tree = empty ? NO_GROUPS_TREE : await this.#deps.tree(ref, call);
    // Aborted while the tree was written: the call is withdrawn, not decided.
    if (!empty && signal.aborted) return 'aborted';
    const r = this.#deps.citations.validate(groups, {
      tree,
      artifactDir: ref.ctx.task.artifactDir, exchangeDir: ref.ctx.task.exchangeDir,
      headerWords: this.#deps.config().policy.citation_header_words,
      // D-P7: a returned handoff carries no output, and a missing done criterion has nothing to cite.
      required: task.out_artifacts.length > 0 && !(call.tool === 'fleet_handoff' && call.input.outcome === 'returned'),
    });
    if (!r.ok) return { allow: false, rule: 'gate.citations', reason: r.reason };
    if (revised.length > 0) {
      const rv = this.#deps.citations.validate(revised, {
        tree, artifactDir: ref.ctx.task.artifactDir, exchangeDir: ref.ctx.task.exchangeDir, headerWords: this.#deps.config().policy.citation_header_words, required: true,
      });
      if (!rv.ok) return { allow: false, rule: 'gate.citations', reason: `revised: ${rv.reason}` };
    }
    if (call.tool === 'fleet_handoff' && call.input.outcome === 'done') {
      const why = this.#outArtifacts(ref, task, tree);
      if (why !== undefined) {
        return { allow: false, rule: 'gate.out-artifact', reason: why.length > REASON_MAX ? `${why.slice(0, REASON_MAX - 3)}...` : why };
      }
    }
    return { allow: true, pinned: r.pinned };
  }

  /**
   * 3c (G471, G475, G527): a done handoff's declared outputs, read now from the writer's own artifact dir. A list output
   * `<n>[]` must be `<n>.json`, read without following links (readJsonFile) and passing checkCards; a non-list output
   * `<o>` travels as the handoff's citations, so an `<o>.json` there in any form refuses the handoff. The reason, if any.
   */
  #outArtifacts(ref: AttemptRef, task: TaskRow, tree: TreeView): string | undefined {
    const dir = ref.ctx.task.artifactDir;
    const policy = this.#deps.config().policy;
    for (const name of task.out_artifacts) {
      if (!ARTIFACT_NAME.test(name)) return `the output ${JSON.stringify(name)} has no valid artifact name, so it cannot be checked`;
      if (name.endsWith('[]')) continue;
      try {
        lstatSync(join(dir, `${name}.json`));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
        return `${name}.json in your artifact dir cannot be checked`;
      }
      // A file tool's write is refused at the call (evaluate.ts outArtifactDeny); this catches a file planted another way.
      return `remove ${name}.json from your artifact dir; non-list outputs such as ${name} travel as handoff citations`;
    }
    const round = revisionCards(this.#deps.store, task.root);
    for (const name of task.out_artifacts) {
      if (!name.endsWith('[]')) continue;
      const validate = (g: CitationGroup[]) => this.#deps.citations.validate(g, {
        tree, artifactDir: dir, exchangeDir: ref.ctx.task.exchangeDir, headerWords: policy.citation_header_words, required: true,
      });
      if (round !== undefined && name === round.over) {
        const read = readJsonFile(join(dir, 'delta.json'));
        if (!read.ok) {
          return `${name}: delta.json in your artifact dir is ${read.why}; in this revision round write the delta there as { kept, revised, cancelled, added }, then hand off again`;
        }
        const c = checkDelta(read.value, validate, { artifactDir: dir, maxCards: policy.max_cards });
        if (!c.ok) return `${name}: delta.json is not a valid delta: ${c.reason}. Fix delta.json, then hand off again`;
        const why = deltaRefusal(c.delta, round.cards, round.qa !== undefined);
        if (why !== null) return `${name}: delta.json is refused: ${why}. Fix delta.json, then hand off again`;
        // check-cards and deliver-delta must see the same output: a list file beside the delta is refused.
        const list = `${name.slice(0, -2)}.json`;
        try {
          lstatSync(join(dir, list));
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
          return `${name}: ${list} in your artifact dir cannot be checked`;
        }
        return `remove ${list} from your artifact dir; this revision round's output is delta.json`;
      }
      const file = `${name.slice(0, -2)}.json`;
      const read = readJsonFile(join(dir, file));
      if (!read.ok) return `${name}: ${file} in your artifact dir is ${read.why}; write it there as a JSON list, then hand off again`;
      if (name === DEFECTS) {   // G81 (owner, 2026-11-15): triage's kept defects, [] when none is kept
        const d = checkDefects(read.value, validate);
        if (!d.ok) return `${name}: ${file} is not a valid defect list: ${d.reason}. Write it as [{ "description": ..., "citations": [groups] }] ([] when none is kept), then hand off again`;
        continue;
      }
      const c = checkCards(read.value, validate, { artifactDir: dir, maxCards: policy.max_cards });
      if (!c.ok) return `${name}: ${file} is not a valid card list: ${c.reason}. Fix ${file}, then hand off again`;
    }
    return undefined;
  }

  #hold(ref: AttemptRef, call: ToolCall, callId: string | undefined, v: { rule: RuleId; reason: string; scopeKey: string; inputKey: string },
    signal: AbortSignal): Promise<CheckResult> {
    // 4b: the ask and its issue in one transaction, so its push goes out at once (a failure denies, as before).
    const { store } = this.#deps;
    const task = this.#task(ref.task);
    const ask = store.tx(() => {
      const id = store.asks.create({
        task: ref.task, attempt: ref.attempt, tool: call.tool, input: call.input, input_key: v.inputKey,
        scope_key: v.scopeKey, reason: v.reason, routed_to: this.#routeOf(task),
      });
      this.#raiseIssue(store.asks.get(id)!, task);
      return id;
    });
    let resolve!: (r: CheckResult) => void;
    const p = new Promise<CheckResult>((r) => { resolve = r; });
    const onAbort = (): void => this.#withdraw(ask);
    this.#held.set(ask, { ref, call, callId, rule: v.rule, signal, onAbort, resolve });
    signal.addEventListener('abort', onAbort, { once: true });
    this.#emit({ kind: 'parked', task: ref.task, ask });
    return p;
  }

  /** The abort listener: never throws. */
  #withdraw(askId: number): void {
    const held = this.#held.get(askId);
    if (held === undefined) return;
    try {
      this.#release(askId, held, { allow: false, rule: held.rule, reason: ABORTED }, 'withdrawn', () => this.#deps.store.asks.withdraw(askId));
    } catch { /* logged by #release; the call has settled */ }
  }

  /**
   * Settle a held call: one tx (write, then the tool_calls row); after it commits, forget the
   * call, drop its abort listener, unpark and resolve. If the tx throws, the call settles as a
   * deny, its ask is withdrawn if it can be, and the error is rethrown once the call has settled.
   */
  #release(askId: number, held: HeldCall, r: CheckResult, verdict: string, write: () => void): void {
    let out = r;
    let failure: unknown;
    try {
      this.#deps.store.tx(() => {
        write();
        this.#record(held.ref, held.call, held.callId, r, verdict, held.rule);
      });
    } catch (err) {
      failure = err;
      log('error', 'policy gate: settling a held call failed; denying', { ask: askId, task: held.ref.task, err });
      try { this.#deps.store.asks.withdraw(askId); } catch { /* the ask stays as it was */ }
      out = this.#internalDeny(held.ref, held.call, held.callId);   // the tx rolled back: its row is gone
    }
    this.#held.delete(askId);
    held.signal.removeEventListener('abort', held.onAbort);
    this.#emit({ kind: 'unparked', task: held.ref.task, ask: askId });
    held.resolve(out);
    if (failure !== undefined) throw failure;
  }

  /** The check's tool_calls row (one per check, written when the call settles). */
  #record(ref: AttemptRef, call: ToolCall, callId: string | undefined, r: CheckResult,
    verdict: string = r.allow ? 'allow' : 'deny', rule: RuleId | undefined = r.allow ? undefined : r.rule): CheckResult {
    this.#deps.store.attempts.recordToolCall({
      attempt: ref.attempt, tool: call.tool, input: call.input, verdict,
      ...(r.allow ? {} : { reason: r.reason }),
      ...(rule !== undefined ? { rule } : {}),
      ...(callId !== undefined ? { call_id: callId } : {}),
    });
    return r;
  }

  /**
   * An internal failure's deny, with a best-effort gate.internal row, so a tool_result finds the gate's row rather than
   * writing an 'engine' one. Only called where no row of this check is committed: every failing path threw from
   * before the check's write, from that write, or from a tx that rolled back. Never throws.
   */
  #internalDeny(ref: AttemptRef, call: ToolCall, callId: string | undefined): CheckResult {
    const r: CheckResult = { allow: false, rule: 'gate.internal', reason: INTERNAL };
    try {
      this.#record(ref, call, callId, r);
    } catch (err) {
      log('error', 'policy gate: recording an internal deny failed', { task: ref.task, attempt: ref.attempt, tool: call.tool, err });
    }
    return r;
  }

  // -------------------------------------------------------------------------------------
  // Helpers.

  /** The ask, if `by` may answer it now; else a GateError. */
  #answerable(askId: number, by: AccountName): AskRow {
    const ask = this.#deps.store.asks.get(askId);
    if (ask === undefined) throw new GateError('not_found', `no ask ${askId}`);
    if (ask.routed_to !== by) throw new GateError('forbidden', `ask ${askId} is routed to ${ask.routed_to ?? 'nobody'}, not ${by}`);
    if (ask.state !== 'pending') throw new GateError('conflict', `ask ${askId} is ${ask.state}, not pending`);
    return ask;
  }

  /** §3 Accounts: the pipeline's account when it is the engineer, else the engineer. */
  #routeOf(task: TaskRow): AccountName {
    const account = this.#deps.store.pipelines.get(this.#topRoot(task))?.account;
    const accounts = this.#deps.config().accounts;
    if (account !== undefined && accounts.get(account)?.engineer === true) return account;
    const engineer = [...accounts.values()].find((a) => a.engineer === true);
    if (engineer === undefined) throw new Error('no engineer account is configured');
    return engineer.name;
  }

  /** The root of the task's top-level pipeline (§9: one issue per top-level pipeline); stops on a cycle. */
  #topRoot(task: TaskRow): TaskId {
    const { store } = this.#deps;
    const seen = new Set<TaskId>();
    let root = task.root;
    while (!seen.has(root)) {
      seen.add(root);
      const parent = store.pipelines.get(root)?.parent_task;
      const up = parent == null ? undefined : store.tasks.get(parent);
      if (up === undefined || seen.has(up.root)) break;
      root = up.root;
    }
    return root;
  }

  /** The type a type-scope grant is for: the held call's, else the task's. */
  #agentType(ask: AskRow, held: HeldCall | undefined): string {
    const type = held?.ref.ctx.type.name ?? this.#deps.store.tasks.get(ask.task)?.agent_type;
    if (type == null) throw new Error(`ask ${ask.id}: its task has no agent type`);
    return type;
  }

  #task(id: TaskId): TaskRow {
    const task = this.#deps.store.tasks.get(id);
    if (task === undefined) throw new Error(`no task ${id}`);
    return task;
  }

  #tripped(attempt: number): boolean {
    return this.#streaks.get(attempt)?.tripped === true;
  }

  /** Fire and forget; a failing or throwing handler is logged, never thrown into the gate. */
  #emit(ev: GateEvent): void {
    try {
      this.#deps.engine.handle(ev).catch((err: unknown) => log('error', 'policy gate: engine event failed', { ev, err }));
    } catch (err) {
      log('error', 'policy gate: engine event failed', { ev, err });
    }
  }
}

/** A handoff (a string, or none yet) with a fleetd note appended. */
export function appendNote(handoff: unknown, note: string): string {
  const prior = typeof handoff === 'string' && handoff.trim() !== '' ? `${handoff.trimEnd()}\n\n` : '';
  return `${prior}fleetd: ${note}`;
}

/**
 * G484 (amended): a spec-revision's `revised` cites at least one file of the reviser's own artifact dir (the revised
 * spec or card it wrote); required on a scope or spec change, checked when present on a clarification. The reason, if any.
 */
function revisedError(revised: unknown, kind: string, artifactDir: string): string | undefined {
  if (revised === undefined && kind === 'clarification') return undefined;
  const own = Array.isArray(revised) && revised.some((g: unknown) => Array.isArray((g as { citations?: unknown } | null)?.citations)
    && (g as { citations: unknown[] }).citations.some((c) => {
      const p = (c as { path?: unknown } | null)?.path;
      return typeof p === 'string' && isAbsolute(p) && normalize(p).startsWith(`${artifactDir}/`);
    }));
  return own ? undefined
    : `revised must cite the revised ${kind === 'clarification' ? 'card' : 'spec'} you wrote in your artifact dir (${artifactDir}), whole, by absolute path`;
}
