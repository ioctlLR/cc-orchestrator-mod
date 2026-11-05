// DiskArtifacts: artifacts on disk with an `artifacts` index row (STEP-2-PLAN.md §3 0e; §6 G47;
// DESIGN §8 Storage, §4 Templates "Nodes declare named artifacts"). FleetPorts' default
// `artifacts` sub-port; it replaces step 1's in-memory map. The rules are pinned in the
// header of test/ports/artifacts.test.ts. Both methods are synchronous (the engine reads inside
// its transaction); logs carry ids and names only, never a value.
//
// Containment rests on one assumption: <p.tasks> is trusted, and a sandbox binds a task's
// `<task>/artifacts` read-write but never `<task>` itself. A worker can then plant anything inside
// artifacts/ (a symlink, a FIFO, a huge file), which read refuses (O_NOFOLLOW, O_NONBLOCK, fstat
// isFile, ARTIFACT_MAX_BYTES), but cannot swap `<task>` for a symlink between write's lstat and
// its rename; write still compares realpath(artifacts dir) with the expected path just before it.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { TaskId } from '../domain.ts';
import type { Paths } from '../daemon/paths.ts';
import type { ArtifactRepo } from '../store/artifacts.ts';
import type { Store } from '../store/store.ts';
import type { TaskRow } from '../store/tasks.ts';
import { atomicWrite } from '../util/atomic-write.ts';
import { log } from '../util/log.ts';
import type { ArtifactsPort } from './fleet-ports.ts';

/** An artifact name: lowercase letters, digits and '-', optionally a list marker '[]' at the end. */
export const ARTIFACT_NAME = /^[a-z0-9-]+(\[\])?$/;

/** Mode of an artifact file (DESIGN §2b: group `fleet` reads fleet state). */
export const ARTIFACT_FILE_MODE = 0o640;
/** Mode of a directory created under p.tasks. */
export const ARTIFACT_DIR_MODE = 0o750;
/** Largest artifact file read: a larger one reads as undefined (a worker can plant any file). */
export const ARTIFACT_MAX_BYTES = 16 * 1024 * 1024;

/** True for a positive safe integer of type number (rejects '3', 1.5, NaN, 0, 2 ** 53). */
export function isTaskId(id: unknown): id is TaskId {
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0;
}

/** <p.tasks>/<task>/artifacts. Throws on a task id that fails isTaskId. Pure. */
export function artifactDir(p: Paths, task: TaskId): string {
  if (!isTaskId(task)) throw new Error(`artifactDir: bad task id ${String(task)}`);
  return path.join(p.tasks, String(task), 'artifacts');
}

/** <artifactDir>/<name without '[]'>.json. Throws on a bad task id or a name that fails ARTIFACT_NAME. Pure. */
export function artifactFile(p: Paths, task: TaskId, name: string): string {
  if (!isTaskId(task)) throw new Error(`artifactFile: bad task id ${String(task)}`);
  if (!ARTIFACT_NAME.test(name)) throw new Error(`artifactFile: bad artifact name ${JSON.stringify(name)}`);
  const base = name.endsWith('[]') ? name.slice(0, -2) : name;
  return path.join(artifactDir(p, task), `${base}.json`);
}

export class DiskArtifacts implements ArtifactsPort {
  readonly store: Store;
  readonly paths: Paths;
  readonly repo: ArtifactRepo;

  /** Keeps its deps only; must never throw (FleetPorts builds one by default). */
  constructor(d: { store: Store; paths: Paths }) {
    this.store = d.store;
    this.paths = d.paths;
    this.repo = d.store.artifacts;
  }

  /** A query: the parsed JSON of the task's <name>.json, or undefined. Never throws. */
  readArtifact(task: TaskRow, name: string): unknown {
    if (!isTaskId(task.id) || !ARTIFACT_NAME.test(name)) {
      log('warn', 'readArtifact: invalid task id or name', { task: String(task.id), name });
      return undefined;
    }
    const file = artifactFile(this.paths, task.id, name);
    for (const dir of [path.join(this.paths.tasks, String(task.id)), path.dirname(file)]) {
      let st: fs.Stats;
      try {
        st = fs.lstatSync(dir);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        log(code === 'ENOENT' ? 'debug' : 'warn', 'readArtifact: directory unreadable', { task: task.id, name, dir, code });
        return undefined;
      }
      if (!st.isDirectory()) {
        log('warn', 'readArtifact: not a real directory (a symlink is not followed)', { task: task.id, name, dir });
        return undefined;
      }
    }
    const r = readJsonFile(file);
    if (!r.ok) {
      log(r.code === 'ENOENT' ? 'debug' : 'warn', `readArtifact: ${r.why}`, { task: task.id, name, ...(r.code !== undefined ? { code: r.code } : {}) });
      return undefined;
    }
    return r.value;
  }

  /** An effect: the file atomically, then its index row. Throws on a bad id, name or value, or an I/O failure. */
  writeArtifact(task: TaskRow, name: string, value: unknown): void {
    if (!isTaskId(task.id)) {
      throw new Error(`writeArtifact: bad task id ${String(task.id)} (artifact ${JSON.stringify(name)})`);
    }
    if (!ARTIFACT_NAME.test(name)) {
      throw new Error(`writeArtifact: task ${task.id} has a bad artifact name ${JSON.stringify(name)}`);
    }
    let text: string;
    try {
      text = JSON.stringify(value);
    } catch (e) {
      throw new Error(`writeArtifact: task ${task.id} artifact ${JSON.stringify(name)} is not JSON-serializable: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (text === undefined) {
      throw new Error(`writeArtifact: task ${task.id} artifact ${JSON.stringify(name)} has no JSON form`);
    }
    if (Buffer.byteLength(text, 'utf8') > ARTIFACT_MAX_BYTES) {
      throw new Error(`writeArtifact: task ${task.id} artifact ${JSON.stringify(name)} is over ${ARTIFACT_MAX_BYTES} bytes`);
    }
    // 0750 whatever the umask, chmodding only the levels this call created (as makeSocketDir does).
    const first = fs.mkdirSync(this.paths.tasks, { recursive: true, mode: ARTIFACT_DIR_MODE });
    if (first !== undefined) {
      for (let d = this.paths.tasks; ; d = path.dirname(d)) {
        fs.chmodSync(d, ARTIFACT_DIR_MODE);
        if (d === first || d === path.dirname(d)) break;
      }
    }
    this.#realDir(path.join(this.paths.tasks, String(task.id)));
    const dir = artifactDir(this.paths, task.id);
    this.#realDir(dir);
    const expected = path.join(fs.realpathSync(this.paths.tasks), String(task.id), 'artifacts');
    const real = fs.realpathSync(dir);
    if (real !== expected) {
      throw new Error(`writeArtifact: task ${task.id} artifacts dir resolves to ${real}, not ${expected}`);
    }
    const file = artifactFile(this.paths, task.id, name);
    atomicWrite(file, text, ARTIFACT_FILE_MODE);
    const buf = Buffer.from(text, 'utf8');
    this.repo.put({
      task: task.id,
      name,
      path: file,
      kind: 'json',
      bytes: buf.length,
      sha256: createHash('sha256').update(buf).digest('hex'),
    });
  }

  /** Create dir if missing (mode ARTIFACT_DIR_MODE, umask-proof); a present entry must be a real directory, never a symlink. */
  #realDir(dir: string): void {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      fs.mkdirSync(dir, { mode: ARTIFACT_DIR_MODE });
      fs.chmodSync(dir, ARTIFACT_DIR_MODE);
      return;
    }
    if (!st.isDirectory()) throw new Error(`writeArtifact: ${dir} is not a real directory (a symlink is not followed)`);
  }
}

/**
 * A JSON file a worker may have planted anything at, parsed: opened O_RDONLY | O_NOFOLLOW | O_NONBLOCK (a symlink is
 * refused, a FIFO never blocks), fstat'd before any read (a regular file only), at most ARTIFACT_MAX_BYTES. Never throws.
 */
export function readJsonFile(file: string): { ok: true; value: unknown } | { ok: false; why: string; code?: string } {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, why: 'not a regular file' };
    if (st.size > ARTIFACT_MAX_BYTES) return { ok: false, why: `over ${ARTIFACT_MAX_BYTES} bytes` };
    const text = readBounded(fd, ARTIFACT_MAX_BYTES);
    if (text === undefined) return { ok: false, why: `grew over ${ARTIFACT_MAX_BYTES} bytes while read` };
    try {
      return { ok: true, value: JSON.parse(text) };
    } catch {
      return { ok: false, why: 'not valid JSON' };
    }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return { ok: false, why: code === 'ENOENT' ? 'missing' : code === 'ELOOP' ? 'a symlink (not followed)' : 'unreadable', ...(typeof code === 'string' ? { code } : {}) };
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* best-effort; the read already returned */ }
    }
  }
}

/** The fd's contents as UTF-8, or undefined once more than max bytes have been read. */
function readBounded(fd: number, max: number): string | undefined {
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const buf = Buffer.allocUnsafe(64 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, null);
    if (n === 0) break;
    total += n;
    if (total > max) return undefined;
    chunks.push(n === buf.length ? buf : buf.subarray(0, n));
  }
  return Buffer.concat(chunks, total).toString('utf8');
}
