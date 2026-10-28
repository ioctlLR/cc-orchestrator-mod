// one-off: what 6c's test-run and integrate write into a task's artifact dir (STEP-2-PLAN §3 6c; DESIGN
// §4a "The exchange dir holds one-off files only": a test report, an integrate conflict diff). 7a's
// delivery copies only files under the sender's artifact dir (G274, dirs.test.ts D6), so a report a
// fixer must receive goes there, not to 6a's reports/ log.
//
// - The dir is `<tasks>/<task>/artifacts/` (ports/artifacts.ts artifactDir), each level made 0750 when
//   absent and refused when present as anything but a real directory (no symlink is followed).
// - Each file is new: `<stem>-<n>.<ext>`, n one past the highest on disk, created O_EXCL|O_NOFOLLOW, so
//   nothing is overwritten or written through. No `artifacts` row: these are files, not named artifacts.

import fs from 'node:fs';
import path from 'node:path';
import type { Paths } from '../daemon/paths.ts';
import type { TaskId } from '../domain.ts';
import { ARTIFACT_DIR_MODE, ARTIFACT_FILE_MODE, artifactDir } from '../ports/artifacts.ts';

function realDir(dir: string): void {
  try {
    if (!fs.lstatSync(dir).isDirectory()) throw new Error(`one-off: ${dir} is not a real directory`);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  try {
    fs.mkdirSync(dir, { mode: ARTIFACT_DIR_MODE });
    fs.chmodSync(dir, ARTIFACT_DIR_MODE);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  if (!fs.lstatSync(dir).isDirectory()) throw new Error(`one-off: ${dir} is not a real directory`);
}

/** The task's artifact dir, made when absent. */
function ensureArtifactDir(p: Paths, task: TaskId): string {
  fs.mkdirSync(p.tasks, { recursive: true, mode: ARTIFACT_DIR_MODE });
  realDir(path.join(p.tasks, String(task)));
  const dir = artifactDir(p, task);
  realDir(dir);
  return dir;
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Opens a new `<dir>/<stem>-<n>.<ext>` for writing; returns its path and fd. */
function openNew(dir: string, stem: string, ext: string): { file: string; fd: number } {
  const re = new RegExp(`^${escapeRegExp(stem)}-([0-9]+)\\.${escapeRegExp(ext)}$`);
  let n = 0;
  for (const e of fs.readdirSync(dir)) {
    const m = re.exec(e);
    if (m) n = Math.max(n, Number(m[1]));
  }
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;
  for (let tries = 0; ; tries++) {
    n += 1;
    const file = path.join(dir, `${stem}-${n}.${ext}`);
    try {
      const fd = fs.openSync(file, flags, ARTIFACT_FILE_MODE);
      return { file, fd };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || tries >= 1000) throw error;
    }
  }
}

function writeAll(fd: number, buf: Buffer): void {
  for (let off = 0; off < buf.length;) off += fs.writeSync(fd, buf, off, buf.length - off);
}

/**
 * A new file in the task's artifact dir holding `head` and then, when given, the bytes of the regular
 * file `copyOf` (6a's report: opened O_NOFOLLOW, never a FIFO). Returns its path.
 */
export function writeOneOff(p: Paths, task: TaskId, stem: string, ext: string, head: string, copyOf?: string): string {
  const { file, fd } = openNew(ensureArtifactDir(p, task), stem, ext);
  try {
    writeAll(fd, Buffer.from(head, 'utf8'));
    if (copyOf !== undefined) {
      let src: number | undefined;
      try {
        src = fs.openSync(copyOf, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        if (!fs.fstatSync(src).isFile()) throw new Error(`one-off: ${copyOf} is not a regular file`);
        const buf = Buffer.allocUnsafe(1024 * 1024);
        for (;;) {
          const n = fs.readSync(src, buf, 0, buf.length, null);
          if (n === 0) break;
          writeAll(fd, buf.subarray(0, n));
        }
      } finally {
        if (src !== undefined) fs.closeSync(src);
      }
    }
  } finally {
    fs.closeSync(fd);
  }
  return file;
}

/** `s` cut to its first `n` whitespace-separated words (a citation group header within policy's cap). */
export function capWords(s: string, n: number): string {
  const words = s.trim().split(/\s+/).filter(Boolean);
  return words.length <= n ? words.join(' ') : words.slice(0, Math.max(1, n)).join(' ');
}
