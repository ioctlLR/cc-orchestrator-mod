// evidence: what cleanup keeps of a closed or cancelled pipeline for a later harness review (BUILD-PLAN step 2
// item 10; DESIGN §4 Cleanup "Evidence", §12b). The rules are pinned in the header of test/runners/cleanup.test.ts;
// in short:
//
// - Under <tasks>/<task>/evidence/: esa/<n>/<session-subdir>/<name>.jsonl.gz, claude/<attempt>/<session>/<rel>.jsonl.gz,
//   claude/<attempt>/<session>.prompt.md.gz (G502), the root's diff.patch.gz, and manifest.json with one item per source. Nothing else of a job or config dir.
// - Sources are untrusted (a job dir is bound writable into ESA's sandbox). Files are opened O_NOFOLLOW | O_NONBLOCK
//   and judged on the opened fd: /proc/self/fd/N must resolve to exactly the path the scan expected, under the real
//   job or workers root (so a dir level swapped for a link after the scan is caught), and fstat must say a regular
//   file with nlink 1; anything else is a skipped item. A link at a dir level is found by lstat and never walked.
//   Everything goes through the thread pool with a timeout, so a stuck disk costs a skipped item, not fleetd.
// - Caps: per file, per pipeline (raw bytes), the diff, the items, the entries a walk visits (non-.jsonl names and
//   dirs count, and the walk stops there) and a total deadline (it stops the walk, the captures and the diff). Each
//   is recorded when hit, and so is a name that is not UTF-8, which node cannot open.
// - A file is written to <dest>.tmp and renamed only after a complete write. What is already at a final name is
//   never touched; a rerun fills in what is missing and replaces only an item that was skipped.
// - The diff's base is refs/fleet/<root>/base (worktrees.ts recordBase), except that a card whose spec branch is
//   still there is measured against it, which also covers a take-in nothing recorded. Never trusted blindly: a
//   base outside the head is replaced by its merge-base with the head.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable, type Transform, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import type { FleetConfig } from '../config/types.ts';
import type { Paths } from '../daemon/paths.ts';
import type { ProjectKey, TaskId } from '../domain.ts';
import { baseRef } from '../git/worktrees.ts';
import { git, gitStream, type GitEnv } from '../git/run.ts';
import { ARTIFACT_DIR_MODE, ARTIFACT_FILE_MODE } from '../ports/artifacts.ts';
import type { Store } from '../store/store.ts';
import { log } from '../util/log.ts';

export const EVIDENCE_FILE_BYTES = 64 * 1024 * 1024;
export const EVIDENCE_PIPELINE_BYTES = 1024 * 1024 * 1024;
export const EVIDENCE_DIFF_BYTES = 64 * 1024 * 1024;
/** The limit on one step (a file, a directory read, the diff's git); the whole capture gets ten of them. */
export const EVIDENCE_TIMEOUT_MS = 120_000;
/** A worker can plant any number of files: past this many items a pipeline's walk stops, and says so. */
export const EVIDENCE_MAX_ITEMS = 10_000;
/** Directory entries one pipeline's walk visits, whatever they are. */
export const EVIDENCE_MAX_ENTRIES = 100_000;

export interface EvidenceLimits {
  fileBytes?: number; pipelineBytes?: number; diffBytes?: number; timeoutMs?: number;
  /** The whole capture's limit; ten times timeoutMs by default. */
  deadlineMs?: number;
  maxEntries?: number;
  /** Every capture streams through this; zlib.createGzip by default. */
  compressor?: () => Transform;
}

export interface EvidenceDeps { paths: Paths; store: Store; config: () => FleetConfig; evidence?: EvidenceLimits }

export interface EvidenceItem {
  source: string; path?: string; bytes: number; truncated?: boolean; skipped?: boolean; reason?: string; base?: string; head?: string;
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const code = (e: unknown): string | undefined => (e as NodeJS.ErrnoException).code;

function timed<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e: unknown) => { clearTimeout(t); reject(e as Error); });
  });
}

interface Run {
  file: number; diff: number; ms: number; left: number; deadline: number; count: number; entries: number; maxEntries: number;
  /** The real paths of `<esa>/jobs` and `<workers>`, resolved once, before any walk. */
  realJobs: string | undefined; realWorkers: string | undefined;
  gz: () => Transform;
}

interface Planned { src: string; rel: string; real: string | undefined }

class TaskScan {
  readonly planned: Planned[] = [];
  readonly items: EvidenceItem[] = [];
  #full = false;
  #halted = false;
  readonly #run: Run;

  constructor(run: Run) {
    this.#run = run;
  }

  skip(source: string, reason: string, bytes = 0): void {
    this.items.push({ source, bytes, skipped: true, reason });
  }

  /** Room for one more item; the first refusal is recorded against `at`. */
  #room(at: string): boolean {
    if (this.#run.count < EVIDENCE_MAX_ITEMS) {
      this.#run.count += 1;
      return true;
    }
    if (!this.#full) this.skip(at, `more than ${EVIDENCE_MAX_ITEMS} items in this pipeline: the walk stopped here`);
    this.#full = true;
    return false;
  }

  plan(src: string, rel: string, real: string | undefined): void {
    if (this.#room(src)) this.planned.push({ src, rel, real });
  }

  /** Whether the walk must stop, recording why once, against `at`. */
  #stopped(at: string): boolean {
    if (this.#halted) return true;
    const why = Date.now() > this.#run.deadline ? 'the capture ran out of time: the walk stopped here'
      : this.#run.entries >= this.#run.maxEntries ? `more than ${this.#run.maxEntries} directory entries in this pipeline: the walk stopped here` : undefined;
    if (why === undefined) return false;
    this.#halted = true;
    this.skip(at, why);
    return true;
  }

  /** The UTF-8 names in a real directory, or null: absent, or a link or other thing, skipped and recorded. */
  async names(dir: string): Promise<string[] | null> {
    if (this.#stopped(dir)) return null;
    try {
      const st = await timed(fsp.lstat(dir), this.#run.ms, `lstat ${dir}`);
      if (!st.isDirectory()) {
        if (this.#room(dir)) this.skip(dir, st.isSymbolicLink() ? 'a symlink: not followed' : 'not a directory');
        return null;
      }
      const read = async (): Promise<string[]> => {
        const out: string[] = [];
        // Not readdir: a directory of millions of planted names is never read past the cap.
        for await (const e of await fsp.opendir(dir)) {
          if (this.#stopped(dir)) break;
          this.#run.entries += 1;
          if (e.name.includes('\uFFFD')) {
            if (this.#room(path.join(dir, e.name))) this.skip(path.join(dir, e.name), 'its name is not UTF-8: it cannot be opened from here');
          } else {
            out.push(e.name);
          }
        }
        return out.sort();
      };
      return await timed(read(), this.#run.ms, `reading ${dir}`);
    } catch (e) {
      if (code(e) === 'ENOENT') return null;
      if (this.#room(dir)) this.skip(dir, errText(e));
      return null;
    }
  }

  /** <dir>/**: every .jsonl as <rel>/..., no link followed; a link at any name is recorded. */
  async walk(dir: string, rel: string, real: string | undefined): Promise<void> {
    const names = await this.names(dir);
    for (const n of names ?? []) {
      const p = path.join(dir, n);
      if (this.#stopped(p)) return;
      let st: fs.Stats;
      try {
        st = await timed(fsp.lstat(p), this.#run.ms, `lstat ${p}`);
      } catch (e) {
        if (code(e) !== 'ENOENT' && this.#room(p)) this.skip(p, errText(e));
        continue;
      }
      if (st.isDirectory()) await this.walk(p, path.join(rel, n), real === undefined ? undefined : path.join(real, n));
      else if (st.isSymbolicLink()) {
        if (this.#room(p)) this.skip(p, 'a symlink: not followed');
      } else if (n.endsWith('.jsonl')) this.plan(p, path.join(rel, n), real === undefined ? undefined : path.join(real, n));
    }
  }
}

/** Makes `dir` under <tasks> a chain of real dirs, ARTIFACT_DIR_MODE whatever the umask; a link or file refuses. */
async function ensureDirs(tasks: string, levels: string[]): Promise<void> {
  const first = await fsp.mkdir(tasks, { recursive: true, mode: ARTIFACT_DIR_MODE });
  if (first !== undefined) {
    for (let d = tasks; ; d = path.dirname(d)) {
      await fsp.chmod(d, ARTIFACT_DIR_MODE);
      if (d === first || d === path.dirname(d)) break;
    }
  }
  let d = tasks;
  for (const l of levels) {
    d = path.join(d, l);
    try {
      await fsp.mkdir(d, { mode: ARTIFACT_DIR_MODE });
      await fsp.chmod(d, ARTIFACT_DIR_MODE);
    } catch (e) {
      if (code(e) !== 'EEXIST') throw e;
      if (!(await fsp.lstat(d)).isDirectory()) throw new Error(`${d} is not a real directory`);
    }
  }
}

/** Whether <tasks>/<task>/evidence can hold anything: absent or a real dir, under a real task dir. */
async function usable(tasks: string, task: TaskId): Promise<boolean> {
  for (const p of [path.join(tasks, String(task)), path.join(tasks, String(task), 'evidence')]) {
    try {
      if (!(await fsp.lstat(p)).isDirectory()) return false;
    } catch (e) {
      if (code(e) === 'ENOENT') return true;
      return false;
    }
  }
  return true;
}

/** A final name's state: free, a captured file, or something else in the way. */
async function destState(dest: string): Promise<'free' | 'captured' | 'blocked'> {
  try {
    return (await fsp.lstat(dest)).isFile() ? 'captured' : 'blocked';
  } catch (e) {
    if (code(e) === 'ENOENT') return 'free';
    throw e;
  }
}

async function dropTemp(tmp: string): Promise<void> {
  try {
    await fsp.rm(tmp, { force: true });
  } catch (e) {
    log('warn', 'evidence: a temp file was not removed', { tmp, error: errText(e) });
  }
}

/** One source file to <dest>.tmp, renamed once whole. Returns its item. */
async function captureFile(run: Run, tasks: string, task: TaskId, p: Planned): Promise<EvidenceItem> {
  const finalRel = `${p.rel}.gz`;
  const dest = path.join(tasks, String(task), 'evidence', finalRel);
  const state = await destState(dest);
  if (state === 'blocked') return { source: p.src, bytes: 0, skipped: true, reason: `${finalRel} is taken by something other than a file` };
  if (state === 'captured') {
    // Captured by a run that died before its manifest: the file stays, and the item says what is known.
    const size = await fsp.lstat(p.src).then((s) => s.size, () => 0);
    return { source: p.src, path: finalRel, bytes: size };
  }
  // O_NONBLOCK: a FIFO cannot hold the open. O_NOFOLLOW: a link fails here. The fd's fstat decides the rest.
  const handle = await timed(fsp.open(p.src, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK), run.ms, `open ${p.src}`);
  try {
    // What was opened, not what was scanned: a dir level swapped for a link since then resolves elsewhere.
    const opened = await timed(fsp.realpath(`/proc/self/fd/${handle.fd}`), run.ms, `resolving ${p.src}`);
    if (p.real === undefined || opened !== p.real) return { source: p.src, bytes: 0, skipped: true, reason: 'it resolved outside the path scanned: a level was swapped for a link' };
    const st = await timed(handle.stat(), run.ms, `fstat ${p.src}`);
    if (!st.isFile()) return { source: p.src, bytes: 0, skipped: true, reason: 'not a regular file' };
    if (st.nlink > 1) return { source: p.src, bytes: st.size, skipped: true, reason: 'a hard link (nlink > 1)' };
    const n = Math.min(st.size, run.file, run.left);
    if (n === 0 && st.size > 0) return { source: p.src, bytes: st.size, skipped: true, reason: "over the pipeline's evidence cap" };
    await ensureDirs(tasks, [String(task), 'evidence', ...path.dirname(finalRel).split(path.sep)]);
    const tmp = `${dest}.tmp`;
    await dropTemp(tmp);   // a killed run's
    run.left -= n;
    let read = 0;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(new Error(`capturing ${p.src} timed out after ${run.ms} ms`)), run.ms);
    const source = n > 0 ? handle.createReadStream({ autoClose: false, start: 0, end: n - 1 }) : Readable.from([]);
    source.on('data', (d: Buffer) => { read += d.length; });
    try {
      await pipeline(source, run.gz(), fs.createWriteStream(tmp, { flags: 'wx', mode: ARTIFACT_FILE_MODE }), { signal: abort.signal });
      await timed(fsp.rename(tmp, dest), run.ms, `rename ${tmp}`);
    } catch (e) {
      await dropTemp(tmp);
      throw e;
    } finally {
      clearTimeout(timer);
      run.left += n - Math.min(read, n);
    }
    const item: EvidenceItem = { source: p.src, path: finalRel, bytes: st.size };
    if (n < st.size) {
      item.truncated = true;
      item.reason = `kept the first ${n} of ${st.size} bytes: over the evidence cap`;
    }
    return item;
  } finally {
    // Not awaited past the limit: a stuck close must not hold cleanup.
    await timed(handle.close(), run.ms, `close ${p.src}`).catch(() => undefined);
  }
}

interface DiffClone { key: ProjectKey; env: GitEnv }

async function revOf(e: GitEnv, ref: string, ms: number): Promise<string | undefined> {
  const r = await git(e, ['rev-parse', '--verify', '-q', `${ref}^{commit}`], { okCodes: [0, 1], timeoutMs: ms });
  const out = r.stdout.trim();
  return r.code === 0 && out !== '' ? out : undefined;
}
async function mergeBase(e: GitEnv, a: string, b: string, ms: number): Promise<string | undefined> {
  const r = await git(e, ['merge-base', a, b], { okCodes: [0, 1], timeoutMs: ms });
  const out = r.stdout.trim();
  return r.code === 0 && out !== '' ? out : undefined;
}
const isAncestor = async (e: GitEnv, a: string, b: string, ms: number): Promise<boolean> =>
  (await git(e, ['merge-base', '--is-ancestor', a, b], { okCodes: [0, 1], timeoutMs: ms })).code === 0;

/** A card measured against its spec branch: the merge-base before its integrate merge, or with the spec's head. */
async function cardBase(e: GitEnv, specHead: string, head: string, ms: number): Promise<string | undefined> {
  if (!await isAncestor(e, head, specHead, ms)) return mergeBase(e, head, specHead, ms);
  const line = (await git(e, ['rev-list', '--first-parent', '--ancestry-path', `${head}..${specHead}`], { timeoutMs: ms })).stdout.trim().split('\n');
  const merge = line[line.length - 1]!;
  return merge === '' ? undefined : mergeBase(e, head, `${merge}^1`, ms);
}

/** The commit the root's branch is measured from, or undefined (header). */
async function baseOf(d: EvidenceDeps, c: DiffClone, root: TaskId, isSpec: boolean, head: string, ms: number): Promise<string | undefined> {
  const parentTask = d.store.pipelines.get(root)?.parent_task ?? null;
  if (!isSpec && parentTask !== null) {
    const specRoot = d.store.tasks.get(parentTask)?.root;
    const specHead = specRoot === undefined ? undefined : await revOf(c.env, `refs/heads/fleet/spec/${specRoot}`, ms);
    if (specHead !== undefined) {
      const b = await cardBase(c.env, specHead, head, ms);
      if (b !== undefined) return b;
    }
  }
  const recorded = await revOf(c.env, baseRef(root), ms);
  if (recorded !== undefined) return await isAncestor(c.env, recorded, head, ms) ? recorded : mergeBase(c.env, recorded, head, ms);
  const target = d.config().projects.get(c.key)?.merge?.target;
  return target === undefined ? undefined : mergeBase(c.env, head, `refs/heads/${target}`, ms);
}

/** The root's diff.patch.gz; its item, or null when it is captured already and the manifest has it. */
async function captureDiff(d: EvidenceDeps, run: Run, root: TaskId, c: DiffClone | undefined, known: boolean): Promise<EvidenceItem | null> {
  if (Date.now() > run.deadline && !known) return { source: 'diff', bytes: 0, skipped: true, reason: 'the capture ran out of time' };
  const skipped = (reason: string): EvidenceItem => ({ source: 'diff', bytes: 0, skipped: true, reason });
  const evDir = path.join(d.paths.tasks, String(root), 'evidence');
  const dest = path.join(evDir, 'diff.patch.gz');
  const state = await destState(dest);
  if (state === 'blocked') return skipped('diff.patch.gz is taken by something other than a file');
  if (state === 'captured') return known ? null : { source: 'diff', path: 'diff.patch.gz', bytes: (await fsp.lstat(dest)).size };
  if (c === undefined) return skipped('no clone: the pipeline has no project, or its clone is gone');
  const specHead = await revOf(c.env, `refs/heads/fleet/spec/${root}`, run.ms);
  const head = specHead ?? await revOf(c.env, `refs/heads/fleet/${root}`, run.ms);
  if (head === undefined) return skipped('no branch');
  const base = await baseOf(d, c, root, specHead !== undefined, head, run.ms);
  if (base === undefined) return skipped(`no base for ${head}`);
  const max = Math.min(run.diff, run.left);
  if (max <= 0) return skipped("over the pipeline's evidence cap");
  await ensureDirs(d.paths.tasks, [String(root), 'evidence']);
  const tmp = `${dest}.tmp`;
  await dropTemp(tmp);
  const gz = run.gz();
  const abort = new AbortController();
  const written = pipeline(gz, fs.createWriteStream(tmp, { flags: 'wx', mode: ARTIFACT_FILE_MODE }), { signal: abort.signal });
  const timer = setTimeout(() => abort.abort(new Error(`writing the diff timed out after ${run.ms} ms`)), run.ms + 1000);
  try {
    const failure = written.then(() => undefined, (e: unknown) => e as Error);
    const r = await gitStream(c.env, ['diff', '--no-color', '--no-ext-diff', '--no-textconv', base, head, '--'], gz as Writable, { maxBytes: max, timeoutMs: run.ms });
    gz.end();
    const err = await failure;
    if (err !== undefined) throw err;
    if (r.timedOut) throw new Error(`git diff timed out after ${run.ms} ms and was killed`);
    if (!r.truncated && r.code !== 0) throw new Error(`git diff exited ${r.code ?? r.signal}: ${r.stderr.trim()}`);
    await timed(fsp.rename(tmp, dest), run.ms, `rename ${tmp}`);
    run.left -= r.bytes;
    return {
      source: 'diff', path: 'diff.patch.gz', bytes: r.bytes, base, head,
      ...(r.truncated ? { truncated: true, reason: `kept the first ${r.bytes} bytes: over the evidence cap` } : {}),
    };
  } catch (e) {
    gz.destroy();
    await written.catch(() => undefined);
    await dropTemp(tmp);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function readManifest(evDir: string): Promise<EvidenceItem[]> {
  try {
    const m = JSON.parse(await fsp.readFile(path.join(evDir, 'manifest.json'), 'utf8')) as { items?: unknown };
    return Array.isArray(m.items) ? m.items as EvidenceItem[] : [];
  } catch {
    return [];
  }
}

async function writeManifest(tasks: string, task: TaskId, items: EvidenceItem[]): Promise<void> {
  await ensureDirs(tasks, [String(task), 'evidence']);
  const file = path.join(tasks, String(task), 'evidence', 'manifest.json');
  const tmp = `${file}.tmp`;
  await dropTemp(tmp);
  await fsp.writeFile(tmp, `${JSON.stringify({ items }, null, 2)}\n`, { flag: 'wx', mode: ARTIFACT_FILE_MODE });
  await fsp.rename(tmp, file);
}

const PROMPT_FILE = /^\d+\.prompt\.md$/;

/** One task's sources: its attempts' job dirs, its config dirs and their prompt files. */
async function scanTask(d: EvidenceDeps, run: Run, task: TaskId): Promise<TaskScan> {
  const scan = new TaskScan(run);
  for (const a of d.store.attempts.byTask(task)) {
    const sessions = path.join(d.paths.esaState, 'jobs', `${task}-${a.n}`, 'sessions');
    if (await scan.names(path.dirname(sessions)) === null) continue;
    for (const k of await scan.names(sessions) ?? []) {
      const dir = path.join(sessions, k);
      for (const n of await scan.names(dir) ?? []) {
        const real = run.realJobs === undefined ? undefined : path.join(run.realJobs, `${task}-${a.n}`, 'sessions', k, n);
        if (n.endsWith('.jsonl')) scan.plan(path.join(dir, n), path.join('esa', String(a.n), k, n), real);
      }
    }
  }
  const workers = path.join(d.paths.workers, String(task));
  for (const attempt of await scan.names(workers) ?? []) {
    for (const session of await scan.names(path.join(workers, attempt)) ?? []) {
      const cfg = path.join(workers, attempt, session);
      if (PROMPT_FILE.test(session)) {
        // G502: buildLine's <seq>.prompt.md (G441); captureFile refuses a link or anything not a regular file.
        scan.plan(cfg, path.join('claude', attempt, session), run.realWorkers === undefined ? undefined : path.join(run.realWorkers, String(task), attempt, session));
        continue;
      }
      if (await scan.names(cfg) === null) continue;
      const real = run.realWorkers === undefined ? undefined : path.join(run.realWorkers, String(task), attempt, session, 'projects');
      await scan.walk(path.join(cfg, 'projects'), path.join('claude', attempt, session), real);
    }
  }
  return scan;
}

const realOf = (p: string, ms: number): Promise<string | undefined> => timed(fsp.realpath(p), ms, `resolving ${p}`).catch(() => undefined);

/**
 * Writes the evidence of `root`'s pipeline. Never rejects: a failure is a skipped item and a log line, and cleanup
 * goes on. `clone` undefined: no diff, a note.
 */
export async function captureEvidence(d: EvidenceDeps, root: TaskId, clone: DiffClone | undefined): Promise<void> {
  const l = d.evidence ?? {};
  const ms = l.timeoutMs ?? EVIDENCE_TIMEOUT_MS;
  const run: Run = {
    file: l.fileBytes ?? EVIDENCE_FILE_BYTES, diff: l.diffBytes ?? EVIDENCE_DIFF_BYTES, ms,
    left: l.pipelineBytes ?? EVIDENCE_PIPELINE_BYTES, deadline: Date.now() + (l.deadlineMs ?? 10 * ms), count: 0,
    entries: 0, maxEntries: l.maxEntries ?? EVIDENCE_MAX_ENTRIES,
    realJobs: await realOf(path.join(d.paths.esaState, 'jobs'), ms), realWorkers: await realOf(d.paths.workers, ms),
    gz: l.compressor ?? ((): Transform => zlib.createGzip()),
  };
  const tasks = d.paths.tasks;
  for (const t of d.store.tasks.byRoot(root)) {
    try {
      if (!await usable(tasks, t.id)) {
        log('warn', 'evidence: the task\'s evidence dir is not usable; nothing captured', { root, task: t.id });
        continue;
      }
      const evDir = path.join(tasks, String(t.id), 'evidence');
      const prior = await readManifest(evDir);
      const scan = await scanTask(d, run, t.id);
      const fresh: EvidenceItem[] = [...scan.items];
      for (const p of scan.planned) {
        if (Date.now() > run.deadline) {
          fresh.push({ source: p.src, bytes: 0, skipped: true, reason: 'the capture ran out of time' });
          continue;
        }
        try {
          fresh.push(await captureFile(run, tasks, t.id, p));
        } catch (e) {
          fresh.push({ source: p.src, bytes: 0, skipped: true, reason: errText(e) });
          log('warn', 'evidence: a source was not captured', { root, task: t.id, source: p.src, error: errText(e) });
        }
      }
      if (t.id === root) {
        try {
          const known = prior.some((i) => i.source === 'diff' && i.skipped !== true);
          const it = await captureDiff(d, run, root, clone, known);
          if (it !== null) fresh.push(it);
        } catch (e) {
          fresh.push({ source: 'diff', bytes: 0, skipped: true, reason: errText(e) });
          log('warn', 'evidence: the diff was not captured', { root, error: errText(e) });
        }
      }
      // An earlier item stands unless it was skipped; a source that is gone downgrades nothing.
      const merged = new Map(prior.map((i) => [i.source, i]));
      let changed = false;
      for (const i of fresh) {
        const old = merged.get(i.source);
        if (old !== undefined && old.skipped !== true) continue;
        if (old !== undefined && JSON.stringify(old) === JSON.stringify(i)) continue;
        merged.set(i.source, i);
        changed = true;
      }
      if (changed) await writeManifest(tasks, t.id, [...merged.values()]);
    } catch (e) {
      log('warn', 'evidence: a task\'s capture failed', { root, task: t.id, error: errText(e) });
    }
  }
}
