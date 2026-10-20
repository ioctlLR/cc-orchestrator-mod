// router-key: reads the router client key file and checks it (STEP-1-PLAN §3 7a, §7 G28; DESIGN §8).
// Never throws. A failure carries a reason and a message that names the file and never the key.
// Read on every call (no cache), so a key written later is seen on the next poll.

import fs from 'node:fs';

export type RouterKeyResult =
  | { ok: true; key: string }
  | { ok: false; reason: 'key_missing' | 'key_mode'; message: string };

/** A key is printable ASCII with no space: anything else would break the Authorization header. */
const KEY_SHAPE = /^[\x21-\x7e]+$/;

export function readRouterKey(file: string): RouterKeyResult {
  const missing = (why: string): RouterKeyResult => ({ ok: false, reason: 'key_missing', message: `router key file ${file}: ${why}` });
  const badMode = (why: string): RouterKeyResult => ({
    ok: false,
    reason: 'key_mode',
    message: `router key file ${file}: ${why}; run: chmod 600 ${file}`,
  });
  let fd: number | undefined;
  try {
    try {
      // O_NONBLOCK so a FIFO at the path cannot block the open; the type and mode are those of the opened
      // file (fstat), so nothing can change between the check and the read. A symlink is followed.
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EACCES' || code === 'EPERM') return badMode('cannot be read');
      return missing('not found');
    }
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return missing('not a regular file');
    if ((st.mode & 0o077) !== 0) {
      return badMode(`mode ${(st.mode & 0o777).toString(8).padStart(3, '0')} lets group or others access it`);
    }
    const key = fs.readFileSync(fd, 'utf8').trim();
    if (key === '') return missing('empty');
    if (!KEY_SHAPE.test(key)) return missing('malformed (a key is printable ASCII with no spaces)');
    return { ok: true, key };
  } catch {
    return missing('cannot be read');
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // nothing to do
      }
    }
  }
}
