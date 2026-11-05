// dirs: exchange dirs and the copy of one-off files into them (STEP-2-PLAN §3 7a; DESIGN §4a "The exchange
// dir holds one-off files only", "Out", §6 Sandboxes, §8 Storage; G47, G273, G274). The rules are pinned in
// the header of test/exchange/dirs.test.ts (D1–D10); in short:
//
// - One dir per fleetd launch: `<tasks>/<task>/exchange/<attempt>-<session>` (the attempts row id and the
//   session's 1-based seq in it). Levels are made 0750 whatever the umask; a level that is a symlink or not
//   a directory is refused (<tasks> is trusted, nothing below it is followed).
// - deliverCitations writes only inside an exchange dir of the receiver. Worktree-relative citations and the
//   receiver's own artifact-dir citations pass unchanged. A citation under the sender's artifact dir is copied
//   to `<dir>/<sender>/<rel>` (a read-only file of its own, replaced in place on redelivery) and cited there,
//   every other field kept. Anything else (a symlink, a path through one, a FIFO, a directory, a missing or
//   over-cap file, any other absolute path) is dropped and listed as undelivered: the sender's artifact dir
//   stays writable to it after its citations were validated, so this is the second line.
// - 3l (the owner's ruling, 2026-11-05): a citation under one of the sender's own exchange dirs (what it was handed)
//   is copied the same way, to `<dir>/<sender>-exchange/<rel>`. After a call's copies, every delivered `.json`
//   copy (a card list, a delta) has each JSON string that is exactly a path delivered in the same call rewritten
//   in place to that path's copy (the layout kept, so cited lines still hold), so the receiver reads paths it can open.
// - Synchronous, like DiskArtifacts: delivery reads at most maxBytes per file, through an fd opened
//   O_NOFOLLOW | O_NONBLOCK and checked with fstat, so a FIFO never blocks it.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Paths } from '../daemon/paths.ts';
import type { Citation, CitationGroup, TaskId } from '../domain.ts';
import { ARTIFACT_DIR_MODE, artifactDir, isTaskId } from '../ports/artifacts.ts';
import { EXCHANGE_MAX_BYTES } from './limits.ts';

export { EXCHANGE_MAX_BYTES };

/** Mode of a delivered copy: readable by fleetd and group `fleet`, never writable (D7). */
const COPY_MODE = 0o440;

export interface Delivery { groups: CitationGroup[]; undelivered: { path: string; reason: string }[] }

/** `<tasks>/<task>/exchange/<attempt>-<session>`. Throws on an id that is not a positive safe integer. Pure. */
export function exchangeDir(p: Paths, task: TaskId, attempt: number, session: number): string {
  for (const [what, id] of [['task', task], ['attempt', attempt], ['session', session]] as const) {
    if (!isTaskId(id)) throw new Error(`exchangeDir: bad ${what} id ${String(id)}`);
  }
  return path.join(p.tasks, String(task), 'exchange', `${attempt}-${session}`);
}

/** Creates `dir` 0750 (umask-proof) when missing; a present entry must be a real directory, never a symlink. */
function realDir(dir: string): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    fs.mkdirSync(dir, { mode: ARTIFACT_DIR_MODE });
    fs.chmodSync(dir, ARTIFACT_DIR_MODE);
    return;
  }
  if (!st.isDirectory()) throw new Error(`exchange: ${dir} is not a real directory (a symlink is not followed)`);
}

/** Makes the exchange dir (each missing level 0750) and returns it; idempotent. */
export function ensureExchangeDir(p: Paths, task: TaskId, attempt: number, session: number): string {
  const dir = exchangeDir(p, task, attempt, session);
  // <tasks> and above as DiskArtifacts makes them: chmodding only the levels this call created.
  const first = fs.mkdirSync(p.tasks, { recursive: true, mode: ARTIFACT_DIR_MODE });
  if (first !== undefined) {
    for (let d = p.tasks; ; d = path.dirname(d)) {
      fs.chmodSync(d, ARTIFACT_DIR_MODE);
      if (d === first || d === path.dirname(d)) break;
    }
  }
  const taskDir = path.join(p.tasks, String(task));
  realDir(taskDir);
  realDir(path.join(taskDir, 'exchange'));
  realDir(dir);
  return dir;
}

const under = (p: string, dir: string): boolean => p.startsWith(dir + path.sep);

class Undeliverable extends Error {}

/**
 * Copies `<art>/<rel>` to `<dest>/<rel>`: every level of the source a real directory, the leaf a regular file
 * of at most maxBytes, read through an fd opened O_NOFOLLOW | O_NONBLOCK whose resolved path must still lie in
 * the artifact dir. The copy is written beside its place and renamed over it, so a redelivery replaces it.
 */
function copyOne(art: string, rel: string, dest: string, maxBytes: number, cited: string, budget: DeliveryBudget | undefined): string {
  const parts = rel.split(path.sep);
  if (parts.some((x) => x === '' || x === '.' || x === '..')) throw new Undeliverable(`${cited} is not a plain path in the sender's artifact dir`);
  for (const level of [path.dirname(art), art, ...parts.slice(0, -1).map((_, i) => path.join(art, ...parts.slice(0, i + 1)))]) {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(level);
    } catch {
      throw new Undeliverable(`${cited} is not a file in the sender's artifact dir`);
    }
    if (!st.isDirectory()) throw new Undeliverable(`${cited} goes through ${level}, which is not a real directory (a symlink is not followed)`);
  }
  const src = path.join(art, rel);
  let fd: number;
  try {
    fd = fs.openSync(src, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    throw new Undeliverable(code === 'ELOOP' ? `${cited} is a symlink` : `${cited} cannot be opened (${code ?? 'error'})`);
  }
  let tmp: string | undefined;
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Undeliverable(`${cited} is not a regular file`);
    if (st.size > maxBytes) throw new Undeliverable(`${cited} is ${st.size} bytes, over the ${maxBytes}-byte cap`);
    if (budget !== undefined && st.size > budget.bytes) {
      throw new Undeliverable(`${cited} is ${st.size} bytes, more than the ${budget.bytes} bytes left of this delivery's cap`);
    }
    const limit = Math.min(maxBytes, budget?.bytes ?? maxBytes);
    let real: string | undefined;
    try { real = fs.readlinkSync(`/proc/self/fd/${fd}`); } catch { /* no /proc: the lstat walk above stands */ }
    if (real !== undefined) {
      const realArt = fs.realpathSync(art);
      if (!under(real, realArt)) throw new Undeliverable(`${cited} resolves outside the sender's artifact dir`);
    }
    const target = path.join(dest, rel);
    let d = path.dirname(dest);
    for (const level of [path.basename(dest), ...parts.slice(0, -1)]) {
      d = path.join(d, level);
      destDir(d, cited);
    }
    let there: fs.Stats | undefined;
    try { there = fs.lstatSync(target); } catch { /* not there yet */ }
    if (there?.isDirectory() === true) throw new Undeliverable(`${cited} would replace a directory an earlier delivery made`);
    tmp = path.join(path.dirname(target), `.${path.basename(target)}.${crypto.randomUUID()}.tmp`);
    const out = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    let total = 0;
    try {
      const buf = Buffer.allocUnsafe(64 * 1024);
      for (;;) {
        const n = fs.readSync(fd, buf, 0, buf.length, null);
        if (n === 0) break;
        total += n;
        if (total > limit) throw new Undeliverable(`${cited} grew past its cap while copied`);
        fs.writeSync(out, buf, 0, n);
      }
      fs.fchmodSync(out, COPY_MODE);
    } finally {
      fs.closeSync(out);
    }
    try {
      fs.renameSync(tmp, target);
    } catch (e) {
      throw new Undeliverable(`${cited} could not be put in place (${(e as NodeJS.ErrnoException).code ?? 'error'})`);
    }
    tmp = undefined;
    if (budget !== undefined) budget.bytes -= total;
    return target;
  } finally {
    fs.closeSync(fd);
    if (tmp !== undefined) fs.rmSync(tmp, { force: true });
  }
}

/**
 * A level of the destination under the exchange dir: made 0750 when missing. A symlink there is not the worker's
 * doing (the dir is read-only to it), so it throws; a file where a directory is needed (an earlier delivery's
 * `x`, now asked for `x/y`) is a clash, and the citation undeliverable.
 */
function destDir(dir: string, cited: string): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    fs.mkdirSync(dir, { mode: ARTIFACT_DIR_MODE });
    fs.chmodSync(dir, ARTIFACT_DIR_MODE);
    return;
  }
  if (st.isDirectory()) return;
  if (st.isSymbolicLink()) throw new Error(`exchange: ${dir} is a symlink (nothing under an exchange dir is followed)`);
  throw new Undeliverable(`${cited} needs ${dir} to be a directory, and an earlier delivery made it a file`);
}

/** What is left of a delivery's byte cap (a first turn's, shared across its calls); each copy takes its size. */
export interface DeliveryBudget { bytes: number }

/** The citation with its path replaced, every other field kept as given. */
const at = (c: Citation, p: string): Citation => ({ ...c, path: p });

/**
 * Delivers a sender's citations to a receiver's exchange dir (see the header). Throws, before anything is
 * copied, when `dir` is not an exchange dir of `receiver`. The input is not mutated.
 */
export function deliverCitations(o: { paths: Paths; dir: string; receiver: TaskId; sender: TaskId;
  groups: CitationGroup[]; maxBytes?: number; budget?: DeliveryBudget }): Delivery {
  if (!isTaskId(o.receiver) || !isTaskId(o.sender)) throw new Error(`deliverCitations: bad task id ${String(o.receiver)} or ${String(o.sender)}`);
  const root = path.resolve(o.paths.tasks, String(o.receiver), 'exchange');
  const dir = path.resolve(o.dir);
  const leaf = path.basename(dir);
  if (path.dirname(dir) !== root || leaf === '' || leaf === '.' || leaf === '..') {
    throw new Error(`deliverCitations: ${o.dir} is not an exchange dir of task ${o.receiver}`);
  }
  for (const level of [path.dirname(root), root, dir]) {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(level);
    } catch {
      throw new Error(`deliverCitations: ${level} does not exist (ensureExchangeDir makes it)`);
    }
    if (!st.isDirectory()) throw new Error(`deliverCitations: ${level} is not a real directory`);
  }
  const maxBytes = o.maxBytes ?? EXCHANGE_MAX_BYTES;
  const own = path.resolve(artifactDir(o.paths, o.receiver));
  const send = path.resolve(artifactDir(o.paths, o.sender));
  const sendEx = path.resolve(o.paths.tasks, String(o.sender), 'exchange');
  const dest = path.join(dir, String(o.sender));
  const copied = new Map<string, string>();   // a delivered absolute path (resolved) → its copy
  const undelivered: Delivery['undelivered'] = [];
  const groups: CitationGroup[] = [];
  for (const g of o.groups) {
    const citations: Citation[] = [];
    for (const c of g.citations) {
      if (!path.isAbsolute(c.path)) { citations.push(at(c, c.path)); continue; }
      const norm = path.resolve(c.path);
      if (under(norm, own)) { citations.push(at(c, c.path)); continue; }
      const fromEx = !under(norm, send) && under(norm, sendEx);
      if (!under(norm, send) && !fromEx) {
        undelivered.push({ path: c.path, reason: `${c.path} is outside the sender's artifact dir, its exchange dirs and the worktree` });
        continue;
      }
      try {
        // `<sender>-exchange` (ids are integers) is a name no artifact path under `<sender>/` can produce (review).
        const target = fromEx
          ? copyOne(sendEx, path.relative(sendEx, norm), path.join(dir, `${o.sender}-exchange`), maxBytes, c.path, o.budget)
          : copyOne(send, path.relative(send, norm), dest, maxBytes, c.path, o.budget);
        copied.set(norm, target);
        citations.push(at(c, target));
      } catch (e) {
        if (!(e instanceof Undeliverable)) throw e;
        undelivered.push({ path: c.path, reason: e.message });
      }
    }
    if (citations.length > 0) groups.push({ header: g.header, citations });
  }
  for (const target of new Set(copied.values())) if (target.endsWith('.json')) rewritePaths(target, copied);
  return { groups, undelivered };
}

/**
 * Rewrites, in a delivered `.json` copy, each JSON string that is exactly a path delivered in the same call to that
 * path's copy (3l: a card list names its card files in the writer's artifact dir, which the receiver cannot read).
 * The raw text is edited, so the layout and any cited lines hold. Replaced through a temp file and a rename.
 * shortcut: the longer paths are not charged to the delivery budget or maxBytes; upgrade if card lists near the cap.
 */
function rewritePaths(target: string, copied: Map<string, string>): void {
  const text = fs.readFileSync(target, 'utf8');
  let out = text;
  for (const [from, to] of copied) out = out.split(JSON.stringify(from)).join(JSON.stringify(to));
  if (out === text) return;
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmp, out, { flag: 'wx', mode: 0o600 });
    fs.chmodSync(tmp, COPY_MODE);
    fs.renameSync(tmp, target);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
