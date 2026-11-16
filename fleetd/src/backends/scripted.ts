// ScriptedBackend: the dev stand-in for Anthropic-typed nodes until item 4 (STEP-2-PLAN §1 "Anthropic seams", §3 9b,
// §6 G54; DESIGN §0 attempt, §4 Outcomes and gates, §4a Out, §10 fleet_handoff/fleet_verdict). The rules (S1–S8) are
// pinned in the header of test/backends/scripted.test.ts; in short:
//
// - Refused without --dev (G54). Answers come from <config>/scripted/<type name>.json: { "<node id>": Step[] }, a
//   step being { handoff: { outcome, summary, review?, cite?: [{ header, file }] } } or { verdict: { decision,
//   target?, notes, defects? } }.
// - Which answer: the node's list at index i = how many earlier tasks of that node (lower seq) the task's pipeline
//   holds, so a send-back's second instance takes the second step and a restart changes nothing (no cursor).
// - Everything is checked before launch resolves: a missing or unreadable file, a node it does not list, an index past
//   the list, a malformed step or a cite file missing or outside scripted/ rejects the launch naming the file;
//   nothing then reaches the gate or the engine (the loop fails the attempt 'harness').
// - launch resolves with a running handle; the answer is delivered after (the loop registers the handle first). It
//   is a result-tool call through the gate as a claude backend's is (backend 'claude', readOnly the type's read_only): a handoff's
//   cite files are copied byte for byte into the artifact dir (at their path under scripted/) and cited there whole;
//   allowed, the engine gets the handoff or verdict with the gate's pinned citations; denied (or the check failing),
//   attempt-failed 'harness'.
// - The handle ends once its answer is delivered; stop() ends it with no handoff, cancel() ends it, hold and release
//   change nothing (Anthropic types are never held, §5). An answer whose handle ended first is not delivered.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FleetConfig } from '../config/types.ts';
import type { CitationGroup, Decision, Outcome } from '../domain.ts';
import { DIAGNOSTICS, type ToolCall } from '../policy/evaluate.ts';
import type { AttemptRef, PolicyGate } from '../policy/gate.ts';
import { defaultRealpath } from '../policy/paths.ts';
import type { Store } from '../store/store.ts';
import type { EngineEvent, TemplateEngine } from '../templates/engine.ts';
import type { Clock } from '../util/clock.ts';
import { log } from '../util/log.ts';
import type { AgentBackend, AttemptHandle, LaunchSpec } from './types.ts';

export interface ScriptedDeps {
  /** Answers are read from <configDir>/scripted/<type name>.json. */
  configDir: string;
  /** false: the constructor throws (G54). */
  dev: boolean;
  gate: Pick<PolicyGate, 'check'>;
  engine: Pick<TemplateEngine, 'handle'>;
  store: Store;
  config: () => FleetConfig;
  clock: Clock;
}

const OUTCOMES: readonly Outcome[] = ['done', 'blocked', 'gave-up', 'returned'];
const DECISIONS: readonly Decision[] = ['accept', 'send-back', 'spec-revision', 'escalate', 'dismiss-defects'];

type VerdictNotes = string | { kind: 'reqs-change' | 'spec-change' | 'clarification'; text: string };
interface Cite { header: string; src: string }
type Step =
  | { kind: 'handoff'; outcome: Outcome; summary: string; review?: 'accept' | 'changes'; cites: Cite[] }
  | { kind: 'verdict'; decision: Decision; target?: string; notes: VerdictNotes; revised?: Cite[]; defects?: string[] };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const lineCount = (s: string): number => s.split('\n').length - (s.endsWith('\n') ? 1 : 0);

/** A scripted file's cap: answers are a few lines each, so anything past it is a mistake. */
export const SCRIPTED_FILE_BYTES = 1024 * 1024;

/**
 * <configDir>/scripted/<type>.json parsed; undefined only when absent (ENOENT). Anything else present but bad (not a
 * regular file, a link, over the cap, unreadable, not JSON) throws, so the loop's G511 check and launch agree.
 */
export function readScriptedFile(file: string): unknown {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
  if (!st.isFile()) throw new Error(st.isSymbolicLink() ? 'a symlink: not followed' : 'not a regular file');
  if (st.size > SCRIPTED_FILE_BYTES) throw new Error(`over ${SCRIPTED_FILE_BYTES} bytes`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** G511: whether a task of `type` at `node` is scripted under --dev: its file lists the node, or is present but bad. */
export function scriptedListsNode(configDir: string, type: string, node: string): boolean {
  try {
    const doc = readScriptedFile(path.join(configDir, 'scripted', `${type}.json`));
    return doc !== undefined && (!isRecord(doc) || Object.hasOwn(doc, node));
  } catch {
    return true;   // present but bad: ScriptedBackend's launch fails naming it, never a silent token spend
  }
}

class ScriptedHandle implements AttemptHandle {
  readonly attemptId: number;
  #ended = false;
  readonly #onEnd: () => void;

  constructor(attemptId: number, onEnd: () => void) {
    this.attemptId = attemptId;
    this.#onEnd = onEnd;
  }

  /** Ends the handle once; true for the call that ended it. */
  end(): boolean {
    if (this.#ended) return false;
    this.#ended = true;
    this.#onEnd();
    return true;
  }

  async hold(): Promise<void> {}
  async release(): Promise<void> {}
  async stop(): Promise<{ handoff?: string }> { this.end(); return {}; }
  async reply(): Promise<void> {}
  async cancel(): Promise<void> { this.end(); }
  state(): ReturnType<AttemptHandle['state']> { return this.#ended ? 'ended' : 'running'; }
}

export class ScriptedBackend implements AgentBackend {
  readonly kind = 'scripted' as const;
  readonly #d: ScriptedDeps;
  readonly #live = new Set<ScriptedHandle>();

  constructor(d: ScriptedDeps) {
    if (!d.dev) throw new Error('ScriptedBackend runs only under --dev (G54)');
    this.#d = d;
  }

  async launch(spec: LaunchSpec): Promise<AttemptHandle> {
    const step = this.#step(spec);
    const h = new ScriptedHandle(spec.attemptId, () => this.#live.delete(h));
    this.#live.add(h);
    setImmediate(() => { void this.#answer(spec, step, h); });
    return h;
  }

  live(): AttemptHandle[] {
    return [...this.#live];
  }

  /** The task's step, every file it names checked (S2, S3); throws an Error naming the file. */
  #step(spec: LaunchSpec): Step {
    const dir = path.join(this.#d.configDir, 'scripted');
    const file = path.join(dir, `${spec.type.name}.json`);
    const bad = (why: string): Error => new Error(`scripted: ${file}: ${why}`);
    let doc: unknown;
    try {
      doc = readScriptedFile(file);
    } catch (e) {
      throw bad(errText(e));
    }
    if (doc === undefined) throw bad('no such file');
    const node = spec.task.node;
    const list = isRecord(doc) && Object.hasOwn(doc, node) ? doc[node] : undefined;
    if (!Array.isArray(list)) throw bad(`no answers for node ${node}`);
    const i = this.#d.store.tasks.byRoot(spec.task.root).filter((t) => t.node === node && t.seq < spec.task.seq).length;
    if (i >= list.length) throw bad(`node ${node} has ${list.length} answers; task ${spec.task.id} needs answer ${i + 1}`);
    const raw: unknown = list[i];
    if (isRecord(raw) && isRecord(raw.handoff)) {
      const hd = raw.handoff;
      if (!OUTCOMES.includes(hd.outcome as Outcome) || typeof hd.summary !== 'string') throw bad(`${node}[${i}]: a handoff needs an outcome and a summary`);
      if (hd.review !== undefined && hd.review !== 'accept' && hd.review !== 'changes') throw bad(`${node}[${i}]: review is accept or changes`);
      const cites: Cite[] = [];
      for (const c of Array.isArray(hd.cite) ? hd.cite : hd.cite === undefined ? [] : [null]) {
        if (!isRecord(c) || typeof c.header !== 'string' || typeof c.file !== 'string') throw bad(`${node}[${i}]: a cite is { header, file }`);
        cites.push({ header: c.header, src: this.#citeFile(dir, c.file, bad) });
      }
      return {
        kind: 'handoff', outcome: hd.outcome as Outcome, summary: hd.summary,
        ...(hd.review !== undefined ? { review: hd.review as 'accept' | 'changes' } : {}), cites,
      };
    }
    if (isRecord(raw) && isRecord(raw.verdict)) {
      const v = raw.verdict;
      const n = v.notes;
      const notesOk = typeof n === 'string' || (isRecord(n) && (n.kind === 'reqs-change' || n.kind === 'spec-change' || n.kind === 'clarification') && typeof n.text === 'string');
      if (!DECISIONS.includes(v.decision as Decision) || !notesOk) throw bad(`${node}[${i}]: a verdict needs a decision and notes (a string or { kind, text })`);
      const revised: Cite[] = [];
      for (const c of Array.isArray(v.revised) ? v.revised : v.revised === undefined ? [] : [null]) {
        if (!isRecord(c) || typeof c.header !== 'string' || typeof c.file !== 'string') throw bad(`${node}[${i}]: a revised entry is { header, file }`);
        revised.push({ header: c.header, src: this.#citeFile(dir, c.file, bad) });
      }
      if (v.target !== undefined && typeof v.target !== 'string') throw bad(`${node}[${i}]: target is a node id`);
      if (v.defects !== undefined && !(Array.isArray(v.defects) && v.defects.every((d) => typeof d === 'string'))) throw bad(`${node}[${i}]: defects is a list of labels`);
      return {
        kind: 'verdict', decision: v.decision as Decision, notes: n as VerdictNotes,
        ...(typeof v.target === 'string' ? { target: v.target } : {}), ...(v.revised !== undefined ? { revised } : {}),
        ...(v.defects !== undefined ? { defects: v.defects as string[] } : {}),
      };
    }
    throw bad(`${node}[${i}]: a step is { handoff } or { verdict }`);
  }

  /** A cite file: a regular file whose real path is inside scripted/'s. */
  #citeFile(dir: string, name: string, bad: (why: string) => Error): string {
    let real: string;
    let base: string;
    try {
      base = fs.realpathSync(dir);
      real = fs.realpathSync(path.resolve(dir, name));
    } catch (e) {
      throw bad(`cite file ${name}: ${errText(e)}`);
    }
    if (!real.startsWith(`${base}${path.sep}`)) throw bad(`cite file ${name} is not inside ${dir}`);
    if (!fs.statSync(real).isFile()) throw bad(`cite file ${name} is not a regular file`);
    return real;
  }

  async #answer(spec: LaunchSpec, step: Step, h: ScriptedHandle): Promise<void> {
    if (h.state() === 'ended') return;
    let ev: EngineEvent;
    try {
      ev = await this.#call(spec, step);
    } catch (e) {
      log('error', 'scripted: answering failed; the attempt fails (harness)', { task: spec.task.id, attempt: spec.attemptId, err: errText(e) });
      ev = { kind: 'attempt-failed', task: spec.task.id, failure: 'harness', handoff: `scripted: ${errText(e)}` };
    }
    if (!h.end()) return;   // stopped or cancelled while the gate decided: not delivered
    try {
      await this.#d.engine.handle(ev);
    } catch (e) {
      log('error', 'scripted: the engine refused the answer', { task: spec.task.id, kind: ev.kind, err: errText(e) });
    }
  }

  /** The step as a result-tool call through the gate (S5, S6), and the engine event it makes (S7 when denied). */
  async #call(spec: LaunchSpec, step: Step): Promise<EngineEvent> {
    let call: ToolCall;
    let revised: CitationGroup[] | undefined;
    if (step.kind === 'handoff') {
      const citations = this.#copy(spec, step.cites);
      call = {
        tool: 'fleet_handoff',
        input: { outcome: step.outcome, summary: step.summary, ...(step.review !== undefined ? { review: step.review } : {}), citations },
      };
    } else {
      revised = step.revised && this.#copy(spec, step.revised);
      call = {
        tool: 'fleet_verdict',
        input: { decision: step.decision, ...(step.target !== undefined ? { target: step.target } : {}), notes: step.notes, ...(revised !== undefined ? { revised } : {}),
          ...(step.defects !== undefined ? { defects: step.defects } : {}), citations: [] },
      };
    }
    const r = await this.#d.gate.check(this.#ref(spec), call, { signal: new AbortController().signal, callId: `scripted-${spec.attemptId}` });
    if (!r.allow) return { kind: 'attempt-failed', task: spec.task.id, failure: 'harness', handoff: `scripted answer denied: ${r.reason}` };
    if (step.kind === 'handoff') {
      return {
        kind: 'handoff', task: spec.task.id, outcome: step.outcome, summary: step.summary,
        ...(step.review !== undefined ? { review: step.review } : {}),
        citations: r.pinned ?? (call.input.citations as CitationGroup[]),
      };
    }
    return {
      kind: 'verdict', task: spec.task.id, decision: step.decision, ...(step.target !== undefined ? { target: step.target } : {}),
      notes: step.notes, ...(revised !== undefined ? { revised } : {}), ...(step.defects !== undefined ? { defects: step.defects } : {}), citations: r.pinned ?? [],
    };
  }

  /** Cite files copied into the artifact dir at their path under scripted/ (so equal basenames never collide), cited whole. */
  #copy(spec: LaunchSpec, cites: Cite[]): CitationGroup[] {
    const base = fs.realpathSync(path.join(this.#d.configDir, 'scripted'));
    return cites.map((c) => {
      const dst = path.join(spec.artifactDir, path.relative(base, c.src));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(c.src, dst);
      return { header: c.header, citations: [{ path: dst, lines: [[1, lineCount(fs.readFileSync(dst, 'utf8'))]] }] };
    });
  }

  #ref(spec: LaunchSpec): AttemptRef {
    let home = os.homedir();
    try { home = defaultRealpath(home); } catch { /* the lexical path then */ }
    return {
      task: spec.task.id,
      attempt: spec.attemptId,
      ctx: {
        backend: 'claude',
        type: spec.type,
        readOnly: spec.type.read_only,
        task: {
          id: spec.task.id, worktree: spec.worktree, exchangeDir: spec.exchangeDir, artifactDir: spec.artifactDir,
          namedPaths: spec.namedPaths ?? [],
        },
        diagnosticsPrefixes: spec.type.diagnostics === true ? [...DIAGNOSTICS] : [],
        executableConfig: this.#d.config().policy.executable_config,
        stopping: false,
        realpath: defaultRealpath,
        home,
      },
    };
  }
}
