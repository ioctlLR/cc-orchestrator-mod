// resync: seeing a worker change a bootstrap input and syncing the worktree (STEP-2-PLAN §3 6b, §6 G51; DESIGN
// §4 Bootstrap "Resync"). The rules are pinned in test/runners/bootstrap/resync.test.ts; in short:
//
// - A file-write call (policy/classify.ts, per the watched backend) to an input triggers on its successful
//   result; after any bash result, an input whose content changed since the baseline triggers. The baseline
//   is retaken after every resync.
// - A trigger: hold({ keepLease: true }); the attempt's `held` event (ESA's hold() returns before the job
//   parks); Bootstrapper.resync; on a failure or an ask, reply (the worker's next message: ESA queues it for
//   a parked job's next prompt); release. One resync at a time per attempt; triggers meanwhile coalesce into
//   one more.
// - A hold that rejects (the attempt ended) runs nothing. unwatch() ends a cycle still waiting for `held`.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AttemptHandle, WorkerEvent } from '../../backends/types.ts';
import type { Backend } from '../../config/types.ts';
import type { TaskId } from '../../domain.ts';
import { classify } from '../../policy/classify.ts';
import type { BootstrapResult, Bootstrapper } from './index.ts';
import { isObject, readRepoBytes, within } from './util.ts';

export interface ResyncDeps { bootstrap: Pick<Bootstrapper, 'resync' | 'inputs'>; worktree(root: TaskId): string }
export interface Watched { attemptId: number; root: TaskId; task: TaskId; handle: AttemptHandle; backend: Backend }

interface State {
  w: Watched;
  worktree: string;
  inputs: Set<string>;
  baseline: Map<string, string | null>;
  /** call ids of writes to an input, and of bash calls, awaiting their result. */
  writes: Set<string>;
  bash: Set<string>;
  running: boolean;
  again: boolean;
  gone: boolean;
  /** Resolves the wait for `held`: true on the event, false when unwatched. */
  onHeld?: (held: boolean) => void;
}

export class ResyncWatcher {
  readonly #d: ResyncDeps;
  readonly #watched = new Map<number, State>();
  readonly #busy = new Set<Promise<void>>();

  constructor(d: ResyncDeps) {
    this.#d = d;
  }

  watch(w: Watched): void {
    const worktree = realOr(this.#d.worktree(w.root));
    const st: State = {
      w, worktree, inputs: new Set(this.#d.bootstrap.inputs(w.root).map((p) => path.normalize(p))),
      baseline: new Map(), writes: new Set(), bash: new Set(), running: false, again: false, gone: false,
    };
    st.baseline = this.#snapshot(st);
    this.#watched.set(w.attemptId, st);
  }

  unwatch(attemptId: number): void {
    const st = this.#watched.get(attemptId);
    if (st === undefined) return;
    st.gone = true;
    st.again = false;
    st.onHeld?.(false);
    this.#watched.delete(attemptId);
  }

  feed(e: WorkerEvent): void {
    const st = this.#watched.get(e.attemptId);
    if (st === undefined) return;
    switch (e.type) {
      case 'call': {
        const c = classify({ tool: e.tool, input: isObject(e.input) ? e.input : {} }, st.w.backend);
        if (c.kind === 'file-write' && c.paths.some((p) => this.#isInput(st, p))) st.writes.add(e.callId);
        else if (c.kind === 'bash') st.bash.add(e.callId);
        return;
      }
      case 'result': {
        if (st.writes.delete(e.callId)) {
          if (!e.isError) this.#trigger(st);
          return;
        }
        const wasBash = st.bash.delete(e.callId) || classify({ tool: e.tool, input: {} }, st.w.backend).kind === 'bash';
        if (wasBash && this.#changed(st)) this.#trigger(st);
        return;
      }
      case 'held':
        st.onHeld?.(true);
        return;
      default:
        return;
    }
  }

  /** Settles once no resync is running or queued, for any attempt. */
  async idle(): Promise<void> {
    while (this.#busy.size > 0) await Promise.allSettled([...this.#busy]);
  }

  #isInput(st: State, p: string): boolean {
    if (p === '') return false;
    const abs = path.resolve(st.worktree, p);
    if (abs === st.worktree || !within(abs, st.worktree)) return false;
    return st.inputs.has(path.relative(st.worktree, abs));
  }

  #snapshot(st: State): Map<string, string | null> {
    const m = new Map<string, string | null>();
    for (const rel of st.inputs) {
      // The guarded reader: a FIFO or a link to /dev/zero never blocks feed(); it stands as unreadable.
      let v: string | null;
      try {
        const b = readRepoBytes(path.join(st.worktree, rel));
        v = b === undefined ? null : createHash('sha256').update(b).digest('hex');
      } catch (error) {
        v = `unreadable: ${(error as Error).message}`;
      }
      m.set(rel, v);
    }
    return m;
  }

  #changed(st: State): boolean {
    const now = this.#snapshot(st);
    for (const [k, v] of now) if (st.baseline.get(k) !== v) return true;
    return false;
  }

  #trigger(st: State): void {
    if (st.running) {
      st.again = true;
      return;
    }
    st.running = true;
    const p = this.#cycle(st).finally(() => {
      st.running = false;
      this.#busy.delete(p);
    });
    this.#busy.add(p);
  }

  async #cycle(st: State): Promise<void> {
    const { handle, root, task } = st.w;
    do {
      st.again = false;
      if (st.gone) return;
      // Waiting from before hold(): the backend may emit `held` before hold() settles.
      const held = new Promise<boolean>((resolve) => { st.onHeld = resolve; });
      try {
        await handle.hold({ keepLease: true });
      } catch {
        st.onHeld = undefined;
        return; // the attempt ended
      }
      const parked = await held;
      st.onHeld = undefined;
      if (!parked) return;
      let res: BootstrapResult;
      try {
        res = await this.#d.bootstrap.resync({ root, task });
      } catch (error) {
        res = { ok: false, reason: `the resync could not run: ${(error as Error).message}`, reports: [] };
      }
      st.baseline = this.#snapshot(st);
      try {
        if (!res.ok) await handle.reply(replyText(res));
      } catch {
        // the attempt ended; the release below fails the same way
      }
      try {
        await handle.release();
      } catch {
        return;
      }
    } while (st.again && !st.gone);
  }
}

function replyText(r: BootstrapResult): string {
  const parts = [`fleetd re-synced the worktree's dependencies after your change to a manifest, and it failed: ${r.reason ?? 'no reason given'}.`];
  if (r.ask !== undefined) parts.push(`It needs a person's approval first (ask ${r.ask}); the new dependency is not installed until then.`);
  if (r.report !== undefined) parts.push(`The report: ${r.report}`);
  return parts.join(' ');
}

function realOr(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}
