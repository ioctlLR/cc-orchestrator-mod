// atomicWrite: write data to a temp file in the target's own directory with an exact mode (umask-proof),
// fsync it, rename it over the target, then fsync the directory. On any failure before the rename, the
// temp file is removed (only if this call created it) and the error rethrown. A failed directory fsync
// also throws, though the target has already been replaced.

import fs from 'node:fs';
import { dirname } from 'node:path';

export function atomicWrite(path: string, data: string | Uint8Array, mode: number): void {
  const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  let fd: number | undefined;
  let created = false;
  try {
    fd = fs.openSync(tmp, 'wx', mode);
    created = true;
    fs.fchmodSync(fd, mode);
    let off = 0;
    while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off);
    fs.fsyncSync(fd);
    const f = fd;
    fd = undefined;
    fs.closeSync(f);
    fs.renameSync(tmp, path);
    created = false; // the temp name no longer exists
    const dfd = fs.openSync(dirname(path), 'r');
    try {
      fs.fsyncSync(dfd);
    } finally {
      fs.closeSync(dfd);
    }
  } catch (error) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // the fd close is best-effort; the original error is what matters
      }
    }
    if (created) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // best-effort; must not hide the original error
      }
    }
    throw error;
  }
}
