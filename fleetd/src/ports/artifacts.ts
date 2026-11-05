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

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { Citation, CitationGroup, TaskId } from '../domain.ts';
import { EXCHANGE_MAX_BYTES } from '../exchange/limits.ts';
import type { Paths } from '../daemon/paths.ts';
import type { ArtifactRepo } from '../store/artifacts.ts';
import type { Store } from '../store/store.ts';
import type { TaskRow } from '../store/tasks.ts';
import { checkDelta } from '../templates/cards.ts';
import type { CardDelta } from '../templates/engine.ts';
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

  /**
   * A query (3d, G528): why `value`'s citations of `from`'s artifact dir could not be copied at a spawn, or undefined.
   * The same rules as writeArtifact's `from`, read-only: nothing is created or read past an fstat. Never throws.
   */
  copyRefusal(from: TaskRow, value: unknown): string | undefined {
    try {
      const plan = this.#copyPlan(from.id, value, '');
      if (plan === undefined) return undefined;
      const budget = { bytes: EXCHANGE_MAX_BYTES };
      for (const [rel, cited] of plan.files) fs.closeSync(this.#openSource(from.id, rel, cited, budget).fd);
      return undefined;
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  /**
   * 3h (G483): `from`'s delta.json, read without following links, checked (checkDelta's shape, G475 first groups in
   * from's dir, the cap; the worktree half of the validator ran at the handoff) and every revised and added card's
   * files put through copyRefusal, all before anything changes. Rejects with the reason; deltaRefusal is planDelta's.
   */
  async deliverDelta(_spec: TaskRow, from: TaskRow, _key: number | undefined, o: { maxCards: number }): Promise<CardDelta> {
    const file = artifactFile(this.paths, from.id, 'delta');
    const read = readJsonFile(file);
    if (!read.ok) throw new Error(`delta.json of task ${from.id} is ${read.why}`);
    const c = checkDelta(read.value, () => ({ ok: true }), { artifactDir: artifactDir(this.paths, from.id), maxCards: o.maxCards });
    if (!c.ok) throw new Error(`delta.json of task ${from.id}: ${c.reason}`);
    for (const card of [...c.delta.revised.map((r) => r.card), ...c.delta.added.map((a) => a.card)]) {
      const why = this.copyRefusal(from, card);
      if (why !== undefined) throw new Error(`delta.json of task ${from.id}: a card's file cannot be copied: ${why}`);
    }
    return c.delta;
  }

  /**
   * An effect: the file atomically, then its index row. Throws on a bad id, name or value, or an I/O failure.
   * With `o.from` (3d, G476): a citation list's citations of from's artifact dir are first copied to
   * `<artifactDir(task)>/<from>/<rel>` and cited there (G529); one that cannot be copied fails the whole write, leaving
   * no copy, artifact file or row (copies go to temp names and are renamed only once all are made).
   */
  writeArtifact(task: TaskRow, name: string, value: unknown, _key?: number, o?: { from?: TaskId }): void {
    if (!isTaskId(task.id)) {
      throw new Error(`writeArtifact: bad task id ${String(task.id)} (artifact ${JSON.stringify(name)})`);
    }
    if (!ARTIFACT_NAME.test(name)) {
      throw new Error(`writeArtifact: task ${task.id} has a bad artifact name ${JSON.stringify(name)}`);
    }
    if (o?.from !== undefined && !isTaskId(o.from)) throw new Error(`writeArtifact: bad from task id ${String(o.from)}`);
    const plan = o?.from !== undefined
      ? this.#copyPlan(o.from, value, path.join(artifactDir(this.paths, task.id), String(o.from))) : undefined;
    if (plan !== undefined) value = plan.value;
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
    if (plan !== undefined) this.#copy(task.id, o?.from as TaskId, plan.files);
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

  /**
   * `value`'s citations of from's artifact dir, checked by path alone: undefined when `value` is not a citation list
   * (nothing to copy); else the list with each such path rewritten under `dest`, and the distinct files (rel → the path
   * as first cited). Any other absolute path (outside the dir, `..` out of it, the dir itself, a NUL) throws naming it.
   */
  #copyPlan(from: TaskId, value: unknown, dest: string): { value: CitationGroup[]; files: Map<string, string> } | undefined {
    if (!isCitationList(value)) return undefined;
    const art = artifactDir(this.paths, from);
    const files = new Map<string, string>();
    const groups = value.map((g) => ({ ...g, citations: g.citations.map((c): Citation => {
      if (!path.isAbsolute(c.path)) return { ...c };
      if (c.path.includes('\0')) throw new Error(`${JSON.stringify(c.path)} holds a NUL`);
      const norm = path.resolve(c.path);
      if (!norm.startsWith(art + path.sep)) throw new Error(`${c.path} is not a file in task ${from}'s artifact dir`);
      const rel = path.relative(art, norm);
      if (!files.has(rel)) files.set(rel, c.path);
      if (files.size > COPY_MAX_FILES) throw new Error(`more than ${COPY_MAX_FILES} files of task ${from}'s artifact dir are cited`);
      return { ...c, path: path.join(dest, rel) };
    }) }));
    return { value: groups, files };
  }

  /**
   * `<artifactDir(from)>/<rel>` opened for a copy: every level a real directory, the leaf opened O_NOFOLLOW |
   * O_NONBLOCK (a FIFO never blocks), fstat'd a regular file within what is left of `budget` (G530, which it takes), its
   * fd's real path exactly the expected one. Throws naming `cited`; the caller closes the fd.
   */
  #openSource(from: TaskId, rel: string, cited: string, budget: { bytes: number }): { fd: number; size: number } {
    const art = artifactDir(this.paths, from);
    const parts = rel.split(path.sep);
    if (parts.some((x) => x === '' || x === '.' || x === '..')) throw new Error(`${cited} is not a plain path in task ${from}'s artifact dir`);
    for (const level of [path.dirname(art), art, ...parts.slice(0, -1).map((_, i) => path.join(art, ...parts.slice(0, i + 1)))]) {
      let st: fs.Stats;
      try {
        st = fs.lstatSync(level);
      } catch {
        throw new Error(`${cited} is not a file in task ${from}'s artifact dir`);
      }
      if (!st.isDirectory()) throw new Error(`${cited} goes through ${level}, which is not a real directory (a symlink is not followed)`);
    }
    let fd: number;
    try {
      fd = fs.openSync(path.join(art, rel), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      throw new Error(code === 'ELOOP' ? `${cited} is a symlink` : `${cited} cannot be opened (${code ?? 'error'})`);
    }
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile()) throw new Error(`${cited} is not a regular file`);
      if (st.size > budget.bytes) {
        throw new Error(`${cited} is ${st.size} bytes, over the ${budget.bytes} bytes left of the ${EXCHANGE_MAX_BYTES}-byte cap on one value's copies`);
      }
      let real: string | undefined;
      try { real = fs.readlinkSync(`/proc/self/fd/${fd}`); } catch { /* no /proc: the lstat walk above stands */ }
      const expected = path.join(fs.realpathSync(this.paths.tasks), String(from), 'artifacts', rel);
      if (real !== undefined && real !== expected) throw new Error(`${cited} resolves to ${real}, outside task ${from}'s artifact dir`);
      budget.bytes -= st.size;
      return { fd, size: st.size };
    } catch (e) {
      fs.closeSync(fd);
      throw e;
    }
  }

  /** The plan's files copied to `<artifactDir(task)>/<from>/<rel>`: all to temp names first, then renamed in place. */
  #copy(task: TaskId, from: TaskId, files: Map<string, string>): void {
    const dest = path.join(artifactDir(this.paths, task), String(from));
    const budget = { bytes: EXCHANGE_MAX_BYTES };
    const made: { tmp: string; target: string }[] = [];
    try {
      for (const [rel, cited] of files) {
        // Checked again: the writer's dir stayed writable to it after any earlier check.
        const { fd, size } = this.#openSource(from, rel, cited, budget);
        try {
          let d = dest;
          this.#realDir(d);
          for (const part of rel.split(path.sep).slice(0, -1)) this.#realDir(d = path.join(d, part));
          const target = path.join(dest, rel);
          const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${randomUUID()}.tmp`);
          const out = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
          made.push({ tmp, target });
          try {
            const buf = Buffer.allocUnsafe(64 * 1024);
            let total = 0;
            for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) {
              total += n;
              if (total > size) throw new Error(`${cited} grew while it was copied`);
              fs.writeSync(out, buf, 0, n);
            }
            fs.fchmodSync(out, COPY_MODE);
            fs.fsyncSync(out);
          } finally {
            fs.closeSync(out);
          }
        } finally {
          fs.closeSync(fd);
        }
      }
      const placed: string[] = [];
      try {
        while (made.length > 0) {
          const { tmp, target } = made[0]!;
          fs.renameSync(tmp, target);
          made.shift();
          placed.push(target);
        }
      } catch (e) {
        for (const target of placed) fs.rmSync(target, { force: true });   // no copy is left (AF4)
        throw e;
      }
    } finally {
      for (const { tmp } of made) fs.rmSync(tmp, { force: true });
    }
  }
}

/** G590: the most distinct files one value may cite for a copy. */
const COPY_MAX_FILES = 1000;
/** A copied card file: fleetd's own, never writable (as exchange/dirs.ts' delivered copies). */
const COPY_MODE = 0o440;

const isCitationList = (v: unknown): v is CitationGroup[] => Array.isArray(v) && v.every((g: unknown) => {
  const r = g as { header?: unknown; citations?: unknown } | null;
  return typeof r === 'object' && r !== null && typeof r.header === 'string' && Array.isArray(r.citations)
    && r.citations.every((c: unknown) => typeof c === 'object' && c !== null && typeof (c as { path?: unknown }).path === 'string');
});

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
