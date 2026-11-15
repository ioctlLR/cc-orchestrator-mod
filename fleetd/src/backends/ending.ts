// ending: an attempt's result event to the engine, with a fallback when the engine refuses it (owner, 2026-11-08).
// The backend has already ended the session when it sends a handoff, verdict, escalation or answer; if the engine
// then throws (pipeline 12: a send-back to "task 13"), nothing else would end the attempt, and the task stayed
// running with no process. So the attempt is failed as a harness failure instead, with the refusal as its handoff:
// under max_attempts the task is retried with that note, and at max (or on a rung) it goes to the user (ladder.ts
// isHarness), whose rung raises the issue.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ARTIFACT_MAX_BYTES } from '../ports/artifacts.ts';
import type { ArtifactRepo } from '../store/artifacts.ts';
import type { EngineEvent } from '../templates/engine.ts';
import { log } from '../util/log.ts';

const RESULTS: ReadonlySet<EngineEvent['kind']> = new Set(['handoff', 'verdict', 'escalate', 'answer']);

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** `onError(stage, err)`: 'event' when the engine refused `ev`, 'fallback' when failing the attempt failed too. */
export function deliverResult(engine: { handle(ev: EngineEvent): Promise<void> }, ev: EngineEvent,
  onError: (stage: 'event' | 'fallback', err: unknown) => void): void {
  const fallback = (err: unknown): void => {
    onError('event', err);
    if (!RESULTS.has(ev.kind) || !('task' in ev) || typeof ev.task !== 'number') return;
    const failed: EngineEvent = { kind: 'attempt-failed', task: ev.task, failure: 'harness',
      handoff: `fleetd could not act on this attempt's ${ev.kind}: ${errText(err)}` };
    let p: Promise<void>;
    try { p = engine.handle(failed); } catch (e) { p = Promise.reject(e); }
    p.catch((e: unknown) => onError('fallback', e));
  };
  try {
    engine.handle(ev).catch(fallback);
  } catch (err) {
    fallback(err);
  }
}

/**
 * Owner, 2026-11-09 (a scout's answers.md): when an attempt ends `done` (or `returned`, D-P7: a returned.md), each regular file directly in its artifact dir
 * is indexed as an `output` artifact named by its file name, so fleet_result and download links reach it; the file
 * itself already stays with the task. Checked as esa/events.ts checks a spill (a worker can plant anything there): no
 * link, no FIFO, at most ARTIFACT_MAX_BYTES, the opened file the one listed. A name fleetd already indexed as another
 * kind (its own JSON artifacts) is never replaced.
 */
export function keepOutputs(repo: Pick<ArtifactRepo, 'get' | 'put'>, task: number, artifactDir: string): void {
  let names: string[];
  try {
    names = fs.readdirSync(artifactDir);
  } catch {
    return;
  }
  for (const name of names.sort()) {
    const p = path.join(artifactDir, name);
    const skip = (why: string): void => log('warn', `outputs: ${name} not kept: ${why}`, { task });
    // fleetd's own `<name>.json` (artifactFile) is indexed already, under its artifact name.
    const base = name.endsWith('.json') ? name.slice(0, -5) : undefined;
    if (base !== undefined && [base, `${base}[]`].some((n) => repo.get(task, n)?.path === p)) continue;
    const have = repo.get(task, name);
    if (have !== undefined && have.kind !== 'output' && have.kind !== 'spill') { skip(`fleetd's own ${have.kind} artifact has that name`); continue; }
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    if (st === undefined || !st.isFile()) continue;   // a dir, link or FIFO: not an output
    if (st.size > ARTIFACT_MAX_BYTES) { skip(`larger than ${ARTIFACT_MAX_BYTES} bytes`); continue; }
    let fd: number;
    try {
      fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    } catch {
      skip('cannot be opened'); continue;
    }
    try {
      const fst = fs.fstatSync(fd);
      if (!fst.isFile() || fst.ino !== st.ino || fst.dev !== st.dev) { skip('replaced while it was read'); continue; }
      const hash = crypto.createHash('sha256');
      const buf = Buffer.allocUnsafe(64 * 1024);
      let bytes = 0;
      for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) {
        bytes += n;
        if (bytes > ARTIFACT_MAX_BYTES) break;
        hash.update(buf.subarray(0, n));
      }
      if (bytes > ARTIFACT_MAX_BYTES) { skip(`larger than ${ARTIFACT_MAX_BYTES} bytes`); continue; }
      repo.put({ task, name, path: p, kind: 'output', bytes, sha256: hash.digest('hex') });
    } finally {
      fs.closeSync(fd);
    }
  }
}
