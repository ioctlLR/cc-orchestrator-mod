// Stop with a handoff, and replacements (STEP-2-PLAN §3 5a; DESIGN §0 attempt; §2a X9, X10, R6; §4 Loop detection;
// §5 Paused, Endpoint outage; §6 Replacement; §11a; G29, G59, G96). The rules (S1, S2, O2, C1's cap, R1) are pinned
// in the header of test/esa/replace.test.ts; the harness question (G1, G2), the outage's handoff (O1) and C1's
// count live in EsaBackend, which reads ROUTER_ENDINGS_CAP from here.
//
// stopAttempt: 'model' only for a running job whose model (the attempts row's) is resident, else 'file', so a stop
// never swaps a model in; the handoff ESA returns goes on the attempts row whatever its state. A handle is stopped
// once: a second stopAttempt of it waits on the first and returns its handoff.
//
// replaceAfterRestart (8b calls it after resumeEffects): every running attempts row of a running task gets its
// handoff (the row's own, else ESA's fallback over its latest job's transcripts) and the task is requeued through
// the engine's outage event, so no attempt is used and the row stays running; 8b's claim then says replacement, and
// replacementFor gives the LaunchSpec its row and handoff. The launch clears the row's handoff (EsaBackend).
// R2 (4k, G445): an Anthropic row (endpoint 'anthropic') with no handoff of its own gets 4h's transcript handoff from
// its latest session's config dir (that session's engine id when known), redacted with the account's token forms
// when its token is readable; a check's row gets none (its output is discarded and it is re-run).

import { transcriptHandoff } from '../anthropic/handoff.ts';
import { sessionPaths } from '../anthropic/launch.ts';
import { secretForms } from '../anthropic/redact.ts';
import { readToken } from '../anthropic/token.ts';
import type { AgentBackend, AttemptHandle } from '../backends/types.ts';
import type { Paths } from '../daemon/paths.ts';
import type { AccountName, TaskId } from '../domain.ts';
import type { AttemptRow } from '../store/attempts.ts';
import type { Store } from '../store/store.ts';
import type { TaskRow } from '../store/tasks.ts';
import type { TemplateEngine } from '../templates/engine.ts';
import type { Ports } from '../templates/ports.ts';
import { appendNote } from '../policy/gate.ts';
import { log } from '../util/log.ts';
import type { EsaBackend } from './backend.ts';
import { RESTART_WHY, handoffFromJob } from './handoff-file.ts';

export type StopHandoff = 'model' | 'file';

/** G96 (G200 proposes policy.json `router_endings_cap`): the router endings an attempts row may take while the
 *  monitor can launch; the cap-th is an attempt failure. */
export const ROUTER_ENDINGS_CAP = 3;

/** X9, R6: a model turn only for a running job on a resident model. */
export function stopMode(state: ReturnType<AttemptHandle['state']>, resident: boolean): StopHandoff {
  return state === 'running' && resident ? 'model' : 'file';
}

export interface StopDeps { store: Store; resident: (model: string) => boolean }

/** Stops already asked for, per handle: one stop per job. */
const stopping = new WeakMap<AttemptHandle, Promise<string | undefined>>();

/** Stop the attempt's job with a handoff (S1); the handoff on the attempts row and returned. */
export function stopAttempt(d: StopDeps, handle: AttemptHandle): Promise<string | undefined> {
  const seen = stopping.get(handle);
  if (seen !== undefined) return seen;
  const state = handle.state();
  if (state === 'ended') return Promise.resolve(undefined);
  const p = (async (): Promise<string | undefined> => {
    let resident = false;
    if (state === 'running') {
      const model = d.store.attempts.get(handle.attemptId)?.model;
      resident = model !== undefined && d.resident(model);
    }
    const r = await handle.stop({ handoff: stopMode(state, resident) });
    if (r.handoff !== undefined) d.store.attempts.setHandoff(handle.attemptId, r.handoff);
    return r.handoff;
  })();
  stopping.set(handle, p);
  p.catch(() => { if (stopping.get(handle) === p) stopping.delete(handle); });   // a failed stop may be asked again
  return p;
}

/**
 * FleetPorts' workers sub-port: the engine's `stop` effect (S2) and its answers. `backend.live()` is every backend's
 * handles, so an answer reaches the task's live attempt by its handle's reply, a Claude agent's as an ESA job's.
 */
export function workersPort(d: StopDeps & {
  backend: Pick<AgentBackend, 'live'>;
  /** D-P19(6): requeue a task whose answer found no live attempt (its session ended), no attempt used. */
  requeue?: (task: TaskId, reason: string) => void;
}):
  Pick<Ports, 'stopTask' | 'deliverAnswer'> {
  const keys = new Set<number>();
  const answered = new Set<number>();
  return {
    stopTask(task: TaskRow, why: 'cancel' | 'superseded', key?: number): void {
      if (key !== undefined) {
        if (keys.has(key)) return;
        keys.add(key);
      }
      for (const h of liveOf(d.store, d.backend, task.id)) {
        stopAttempt(d, h).catch((err: unknown) => log('error', 'esa: stopping a task\'s job failed', { task: task.id, why, err }));
      }
    },
    deliverAnswer(task: TaskRow, answer: unknown, key?: number): void {
      if (key !== undefined) {
        if (answered.has(key)) return;
        answered.add(key);
      }
      const live = liveOf(d.store, d.backend, task.id);
      const text = typeof answer === 'string' ? answer : JSON.stringify(answer);
      if (live.length === 0) {
        // DESIGN §6 Replacement: the asking session is gone (a restart); the answer joins the handoff and the task
        // is requeued, so the replacement starts with it.
        const row = d.store.attempts.byTask(task.id).find((a) => a.state === 'running');
        if (row === undefined || d.store.tasks.get(task.id)?.state !== 'running' || d.requeue === undefined) {
          log('info', 'an answer for a task with no live attempt; dropped', { task: task.id });
          return;
        }
        d.store.attempts.setHandoff(row.id, appendNote(row.handoff, `your question was answered after your session ended: ${text}`));
        d.requeue(task.id, 'its question was answered after its session ended');
        return;
      }
      for (const h of live) {
        h.reply(text).catch((err: unknown) => log('error', 'replying to the task\'s attempt failed', { task: task.id, attempt: h.attemptId, err }));
      }
    },
  };
}

function liveOf(store: Store, backend: Pick<AgentBackend, 'live'>, task: TaskId): AttemptHandle[] {
  return backend.live().filter((h) => store.attempts.get(h.attemptId)?.task === task);
}

/** O2: the task's running attempts row and its handoff, for a replacement's LaunchSpec. */
export function replacementFor(store: Store, task: TaskId): { attemptId: number; attemptN: number; handoff?: string } {
  const row = store.attempts.byTask(task).find((a) => a.state === 'running');
  if (row === undefined) throw new Error(`replacementFor: task ${task} has no running attempt`);
  return { attemptId: row.id, attemptN: row.n, ...(typeof row.handoff === 'string' ? { handoff: row.handoff } : {}) };
}

export interface RestartDeps { store: Store; engine: Pick<TemplateEngine, 'handle'>; paths: Paths }

/**
 * R1 (G59): after a restart, each running attempt of a running task gets its handoff and is requeued. D-P19(6), DESIGN §6
 * Replacement: a parked task's attempt (needs-approval, needs-input) gets its handoff too but stays parked, its ask or
 * question still open; its answer requeues it (PolicyGate #replaceParked, workersPort.deliverAnswer).
 */
export async function replaceAfterRestart(d: RestartDeps): Promise<TaskId[]> {
  const out: TaskId[] = [];
  const parked = [...d.store.tasks.inState('needs-approval'), ...d.store.tasks.inState('needs-input')];
  for (const t of [...d.store.tasks.inState('running'), ...parked]) {
    const row = d.store.attempts.byTask(t.id).find((a) => a.state === 'running');
    if (row === undefined) continue;
    if (typeof row.handoff !== 'string' && row.endpoint === ANTHROPIC) {
      const h = t.fn === 'check' ? undefined : claudeHandoff(d, t, row);
      if (h !== undefined) d.store.attempts.setHandoff(row.id, h);
    } else if (typeof row.handoff !== 'string') {
      const job = d.store.attempts.sessions(row.id).map((s) => s.esa_job).filter((j): j is string => j !== null).at(-1);
      const h = job === undefined ? undefined : await handoffFromJob(d.paths.esaState, job, RESTART_WHY);
      if (h !== undefined) d.store.attempts.setHandoff(row.id, h);
    }
    if (t.state !== 'running') continue;
    try {
      await d.engine.handle({ kind: 'outage', task: t.id });
    } catch (err) {
      log('error', 'esa: requeueing a running task after a restart failed', { task: t.id, attempt: row.id, err });
      continue;
    }
    out.push(t.id);
  }
  return out;
}

const ANTHROPIC = 'anthropic';

/** R2: the transcript handoff of the row's latest session, or undefined (no session, nothing in the transcript). */
function claudeHandoff(d: RestartDeps, t: TaskRow, row: AttemptRow): string | undefined {
  const session = d.store.attempts.sessions(row.id).at(-1);
  if (session === undefined) return undefined;
  const { configDir } = sessionPaths(d.paths, t.id, row.n, session.seq);
  const secrets = tokenForms(d.paths, row.account);
  return transcriptHandoff(configDir, RESTART_WHY, {
    ...(session.engine_session_id !== null ? { sessionId: session.engine_session_id } : {}),
    ...(secrets.length > 0 ? { secrets } : {}),
  });
}

/** The account's token forms when its token file is readable, else none (the token itself is never kept). */
function tokenForms(paths: Paths, account: AccountName): string[] {
  try {
    const token = readToken(paths, account);
    return token === undefined ? [] : secretForms(token);
  } catch {
    return [];
  }
}
