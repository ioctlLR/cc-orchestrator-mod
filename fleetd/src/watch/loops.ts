// The loop detector (STEP-2-PLAN §3 7b; DESIGN §4 Loop detection and stopping; §2a X2, R14; G53, G216, G325). Pure:
// no clock, no store, no git. One per launch; the backend feeds it every WorkerEvent of the launch (the wiring is
// src/esa/backend.ts; its rules are pinned in test/esa/loops-wiring.test.ts, the detector's in
// test/watch/loops.test.ts: D0, S1–S3, N1–N2, P1–P3).
//
//   sequence     the last k·seq_repeats call entries are seq_repeats copies of one block of k identities (k ≤
//                seq_max_len) whose tree hashes repeat with the same period k (so all one hash for k = 1, and two
//                edits that undo each other for k = 2); an entry joins at its result, with the hash after it.
//   ngram        a worker run (text and thinking from the last call, session or worker request) of at least
//                min_output_tokens words whose last `window` words repeat n-grams above `threshold`.
//   no-progress  more than no_progress_ms of active time (the wiring's activeMs, 7c's union) since the last new
//                tree hash or new artifact (a successful write or edit inside the artifact dir whose path and
//                content were not seen before; never a spill). A relative path is the worktree's (evaluate.ts absOf).
//                baseline(hash) marks the tree at launch as seen, not progress; the backstop counts from o.activeMs
//                (a replacement launch starts its own, P3).
//
// Words stand in for tokens (fleetd has no tokenizer). The n-gram window is kept incrementally: a count of the
// n-grams over the last `window` completed words, so a feed costs its own words, not the window.

import crypto from 'node:crypto';
import path from 'node:path';
import type { WorkerEvent } from '../backends/types.ts';
import type { LoopsConfig } from '../config/types.ts';
import type { TaskId } from '../domain.ts';

/** The worktree's tree hash for a pipeline root (2c's GitSnapshots.treeHash). */
export type TreeHashFn = (root: TaskId) => Promise<string>;

export type LoopTrigger =
  | { kind: 'sequence'; len: number; repeats: number }
  | { kind: 'ngram'; ratio: number; words: number }
  | { kind: 'no-progress'; idleMs: number };

export interface FeedObs {
  /** With a `result`: the tree hash after it. Absent: unchanged. */
  treeHash?: string;
  /** The attempt's active time so far (7c's activeMsOf). Absent: no time passed. */
  activeMs?: number;
}

interface Entry { id: string; hash: string | undefined }

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Keys sorted at every depth, string values trimmed, arrays in order (S1, G53). */
function stable(v: unknown): unknown {
  if (typeof v === 'string') return v.trim();
  if (Array.isArray(v)) return v.map(stable);
  if (isRecord(v)) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort()) out[k] = stable(v[k]);
    return out;
  }
  return v;
}

const identity = (tool: string, input: unknown): string => `${tool}\0${JSON.stringify(stable(input)) ?? 'null'}`;

/** The worker's run of words for the n-gram rule (N1, N2). */
class Run {
  readonly #n: number;
  readonly #window: number;
  /** Completed words; words[i] is the run's word base + i. Trimmed at the front. */
  #words: string[] = [];
  #base = 0;
  #partial = '';
  #lastType: 'text' | 'thinking' | undefined;
  /** n-gram → count, over the n-grams wholly inside the last `window` completed words. */
  readonly #counts = new Map<string, number>();

  constructor(n: number, window: number) {
    this.#n = n;
    this.#window = window;
  }

  get #done(): number {
    return this.#base + this.#words.length;
  }

  get words(): number {
    return this.#done + (this.#partial === '' ? 0 : 1);
  }

  add(type: 'text' | 'thinking', delta: string): void {
    if (this.#lastType !== undefined && this.#lastType !== type) this.#close();   // a switch is a word break
    this.#lastType = type;
    const parts = (this.#partial + delta).split(/\s+/);
    this.#partial = parts.pop() ?? '';
    for (const w of parts) if (w !== '') this.#push(w);
  }

  /** 1 − distinct/total over the last `window` words (the open word included); null with no n-gram. */
  ratio(): number | null {
    const n = this.#n;
    const partial = this.#partial;
    const done = this.#done;
    const len = Math.min(this.#window, this.words);
    const total = len - n + 1;
    if (total <= 0) return null;
    if (partial === '') return 1 - this.#counts.size / total;
    // The window is the last window − 1 completed words plus the open one: drop the oldest counted n-gram when the
    // completed words fill the window, add the one ending at the open word.
    let dropped: string | undefined;
    if (done >= this.#window && this.#window >= n) {
      dropped = this.#gram(done - this.#window);
      this.#dec(dropped);
    }
    let added: string | undefined;
    if (n === 1) added = partial;
    else if (done >= n - 1) added = [...this.#slice(done - n + 1, done), partial].join(' ');
    if (added !== undefined) this.#counts.set(added, (this.#counts.get(added) ?? 0) + 1);
    const distinct = this.#counts.size;
    if (added !== undefined) this.#dec(added);
    if (dropped !== undefined) this.#counts.set(dropped, (this.#counts.get(dropped) ?? 0) + 1);
    return 1 - distinct / total;
  }

  #close(): void {
    if (this.#partial !== '') this.#push(this.#partial);
    this.#partial = '';
  }

  #push(w: string): void {
    this.#words.push(w);
    const done = this.#done;
    const n = this.#n;
    if (done >= n) {
      const g = this.#gram(done - n);
      this.#counts.set(g, (this.#counts.get(g) ?? 0) + 1);
    }
    // The n-gram starting just before the window has left it.
    const leaving = done - this.#window - 1;
    if (leaving >= 0 && leaving + n <= done) this.#dec(this.#gram(leaving));
    // Keep what the window and the open word's n-gram can still need.
    const keep = this.#window + n + 1;
    if (this.#words.length > 2 * keep) {
      const cut = this.#words.length - keep;
      this.#words.splice(0, cut);
      this.#base += cut;
    }
  }

  #slice(from: number, to: number): string[] {
    return this.#words.slice(from - this.#base, to - this.#base);
  }

  #gram(start: number): string {
    return this.#slice(start, start + this.#n).join(' ');
  }

  #dec(g: string): void {
    const c = (this.#counts.get(g) ?? 0) - 1;
    if (c <= 0) this.#counts.delete(g);
    else this.#counts.set(g, c);
  }
}

export class LoopDetector {
  readonly #cfg: LoopsConfig;
  readonly #artifactDir: string | undefined;
  readonly #worktree: string | undefined;
  #tripped = false;
  /** Artifact writes seen: sha256 of (resolved path, the input but its path). */
  readonly #artifacts = new Set<string>();
  /** call id → its identity, from the `call` event (a result carries no input). */
  readonly #calls = new Map<string, { id: string; tool: string; input: unknown }>();
  readonly #entries: Entry[] = [];
  #hash: string | undefined;
  readonly #seen = new Set<string>();
  #active: number;
  #progressAt: number;
  #run: Run;

  constructor(cfg: LoopsConfig, o: { artifactDir?: string; worktree?: string; activeMs?: number } = {}) {
    this.#cfg = cfg;
    this.#artifactDir = o.artifactDir === undefined ? undefined : path.resolve(o.artifactDir);
    this.#worktree = o.worktree === undefined ? undefined : path.resolve(o.worktree);
    this.#active = o.activeMs ?? 0;
    this.#progressAt = this.#active;
    this.#run = this.#newRun();
  }

  /** The tree at launch: seen (a later result back at it is no new diff), not progress. */
  baseline(hash: string): void {
    if (this.#tripped) return;
    this.#seen.add(hash);
    if (this.#hash === undefined && this.#entries.length === 0) this.#hash = hash;
  }

  feed(e: WorkerEvent, o: FeedObs = {}): LoopTrigger | null {
    if (this.#tripped) return null;
    const t = this.#feed(e, o);
    if (t !== null) this.#tripped = true;
    return t;
  }

  #feed(e: WorkerEvent, o: FeedObs): LoopTrigger | null {
    if (o.activeMs !== undefined && Number.isFinite(o.activeMs)) this.#active = o.activeMs;
    switch (e.type) {
      case 'call':
        this.#calls.set(e.callId, { id: identity(e.tool, e.input), tool: e.tool, input: e.input });
        this.#run = this.#newRun();
        return null;   // D0
      case 'session':
        this.#run = this.#newRun();
        return this.#idle();
      case 'request':
        if (e.purpose === 'worker') this.#run = this.#newRun();   // R14: a summarizer's request is no break
        return this.#idle();
      case 'text':
      case 'thinking': {
        this.#run.add(e.type, e.delta);
        const ng = this.#cfg.ngram;
        if (this.#run.words >= ng.min_output_tokens) {
          const ratio = this.#run.ratio();
          if (ratio !== null && ratio > ng.threshold) return { kind: 'ngram', ratio, words: this.#run.words };
        }
        return this.#idle();
      }
      case 'result':
        return this.#result(e, o);
      default:
        return this.#idle();
    }
  }

  #result(e: Extract<WorkerEvent, { type: 'result' }>, o: FeedObs): LoopTrigger | null {
    const call = this.#calls.get(e.callId);
    this.#calls.delete(e.callId);
    if (o.treeHash !== undefined) {
      this.#hash = o.treeHash;
      if (!this.#seen.has(o.treeHash)) {
        this.#seen.add(o.treeHash);
        this.#progressAt = this.#active;
      }
    }
    if (!e.isError && call !== undefined && this.#newArtifact(call.tool, call.input)) this.#progressAt = this.#active;

    const max = this.#cfg.seq_max_len * this.#cfg.seq_repeats;
    this.#entries.push({ id: call?.id ?? identity(e.tool, null), hash: this.#hash });
    if (this.#entries.length > max) this.#entries.splice(0, this.#entries.length - max);
    const seq = this.#sequence();
    return seq ?? this.#idle();
  }

  /** S2: the smallest k whose block (identities and the hashes after them) repeats seq_repeats times at the end. */
  #sequence(): LoopTrigger | null {
    const es = this.#entries;
    const r = this.#cfg.seq_repeats;
    if (r < 1) return null;
    for (let k = 1; k <= this.#cfg.seq_max_len; k++) {
      const span = k * r;
      if (es.length < span) break;
      const from = es.length - span;
      let ok = true;
      for (let i = from + k; i < es.length && ok; i++) {
        if (es[i]!.hash !== es[i - k]!.hash || es[i]!.id !== es[i - k]!.id) ok = false;
      }
      if (ok) return { kind: 'sequence', len: k, repeats: r };
    }
    return null;
  }

  /** P3: strictly more than no_progress_ms of active time since the last progress. */
  #idle(): LoopTrigger | null {
    const idleMs = this.#active - this.#progressAt;
    return idleMs > this.#cfg.no_progress_ms ? { kind: 'no-progress', idleMs } : null;
  }

  /**
   * P2: a write or edit inside the artifact dir (lexically; a relative path is the worktree's) whose path and
   * content (the input but its path) were not seen before: rewriting the same note is no progress.
   */
  #newArtifact(tool: string, input: unknown): boolean {
    if (this.#artifactDir === undefined || (tool !== 'write' && tool !== 'edit') || !isRecord(input)) return false;
    const raw = input.path;
    if (typeof raw !== 'string') return false;
    const p = raw.trim();
    let abs: string;
    if (path.isAbsolute(p)) abs = path.resolve(p);
    else if (this.#worktree !== undefined && p !== '') abs = path.resolve(this.#worktree, p);
    else return false;
    const rel = path.relative(this.#artifactDir, abs);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return false;
    const { path: _p, ...rest } = input;
    const key = crypto.createHash('sha256').update(`${tool}\0${abs}\0${JSON.stringify(stable(rest)) ?? 'null'}`).digest('hex');
    if (this.#artifacts.has(key)) return false;
    this.#artifacts.add(key);
    return true;
  }

  #newRun(): Run {
    return new Run(this.#cfg.ngram.n, this.#cfg.ngram.window);
  }
}
