// The handoff built from an ESA job's transcripts, for a replacement after a fleetd restart (STEP-2-PLAN §3 5a;
// DESIGN §6 Replacement, §11a; G59). Rule H1 is pinned in the header of test/esa/replace.test.ts.
//
// ESA keeps each job under <esaState>/jobs/<esaJob> (job.js: its jobDir, never the delegate's job_dir, which is
// fleetd's results dir) and rewrites job.json there on every change (touch()), listing the job's pi session files in
// `transcripts`, oldest first. handoffFromJob takes the last listed file that exists and gives ESA's own fallback
// handoff over it (dist/handoff.js, imported by file URL until R18 exports it from external-subagents/core). The job
// dir is ESA's, not the worker's to point: an esaJob that is not one plain path segment, and a transcript that does
// not resolve inside that job's sessions/ dir, are never read; a transcript over TRANSCRIPT_MAX_BYTES is skipped.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** The `why` of a handoff built after a restart (ESA's text reads "…ended without writing a handoff: <why>."). */
export const RESTART_WHY = 'fleetd restarted while the job was running';

/** A transcript larger than this is skipped, not read (readMessages reads the whole file into memory). */
export const TRANSCRIPT_MAX_BYTES = 4 * 1024 * 1024;

interface EsaHandoff {
  readMessages(file: string): unknown[];
  buildFallbackHandoff(messages: unknown[], why: string): string;
}

const HANDOFF_JS = pathToFileURL(path.resolve(import.meta.dirname, '../../../node_modules/external-subagents/dist/handoff.js')).href;
let esaHandoff: Promise<EsaHandoff> | undefined;
const loadEsaHandoff = (): Promise<EsaHandoff> => (esaHandoff ??= import(HANDOFF_JS) as Promise<EsaHandoff>);

/** <esaState>/jobs/<esaJob>: ESA's own dir for the job (job.js jobDir). */
export function esaJobDir(esaState: string, esaJob: string): string {
  return path.join(esaState, 'jobs', esaJob);
}

/** One plain path segment: no separator, not `.` or `..`, not empty, no NUL. */
const plainSegment = (s: string): boolean => s !== '' && s !== '.' && s !== '..' && !s.includes('/') && !s.includes('\0');

const inside = (p: string, root: string): boolean => p.startsWith(root + path.sep);

/** ESA's fallback handoff over the job's last existing transcript; undefined when there is nothing to read. */
export async function handoffFromJob(esaState: string, esaJob: string, why: string): Promise<string | undefined> {
  if (!plainSegment(esaJob)) return undefined;
  const dir = esaJobDir(esaState, esaJob);
  let listed: unknown;
  try {
    listed = (JSON.parse(fs.readFileSync(path.join(dir, 'job.json'), 'utf8')) as { transcripts?: unknown }).transcripts;
  } catch {
    return undefined;
  }
  if (!Array.isArray(listed)) return undefined;
  // The job dir is bound writable into the job's sandbox (job.js R8), so `sessions` itself must be a real directory
  // under the job dir's own resolution, and each transcript must resolve inside it: no link leads elsewhere.
  let sessions: string;
  try {
    sessions = path.join(fs.realpathSync(dir), 'sessions');
    if (!fs.lstatSync(sessions).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  for (let i = listed.length - 1; i >= 0; i--) {
    const t: unknown = listed[i];
    if (typeof t !== 'string' || !path.isAbsolute(t)) continue;
    let real: string;
    try {
      real = fs.realpathSync(t);
      const st = fs.statSync(real);
      if (!st.isFile()) continue;
      if (st.size > TRANSCRIPT_MAX_BYTES) continue;   // never read whole: the one before it
    } catch {
      continue;   // listed but gone: the one before it
    }
    if (!inside(real, sessions)) continue;
    try {
      const esa = await loadEsaHandoff();
      return esa.buildFallbackHandoff(esa.readMessages(real), why);
    } catch {
      return undefined;
    }
  }
  return undefined;
}
