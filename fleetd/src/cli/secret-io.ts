// What the `fleet` commands that store a secret share (router-key set, token set; DESIGN §8): the error
// classes main() maps to exit codes, reading the secret from stdin (a TTY: prompted on stderr with echo
// off, ended at Enter; otherwise read to EOF) under a size cap, and creating a missing config dir (G32).
// Nothing here ever puts input into a message, so a secret never reaches stdout, stderr or an error.

import fs from 'node:fs';
import path from 'node:path';

/** Exit 2, with the usage. */
export class UsageError extends Error {}
/** Exit 1: the command's own message, never input. */
export class Refusal extends Error {}

export const MAX_SECRET_BYTES = 64 * 1024;

/** Reads `stream` to EOF; a Refusal ("too long to be a <what>") once it passes MAX_SECRET_BYTES. */
export function readAll(stream: NodeJS.ReadableStream & { destroy(): unknown }, what = 'key'): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (d: Buffer | string): void => {
      const b = typeof d === 'string' ? Buffer.from(d) : d;
      size += b.length;
      if (size > MAX_SECRET_BYTES) {
        // Stop reading: an endless stream must not keep the process alive.
        stream.removeListener('data', onData);
        stream.removeListener('end', onEnd);
        stream.removeListener('error', onError);
        stream.on('error', () => {});
        stream.destroy();
        reject(new Refusal(`input is too long to be a ${what}`));
        return;
      }
      chunks.push(b);
    };
    const onEnd = (): void => resolve(Buffer.concat(chunks).toString('utf8'));
    const onError = (e: Error): void => reject(e);
    stream.on('data', onData);
    stream.on('end', onEnd);
    stream.on('error', onError);
  });
}

/**
 * Prompts on stderr and reads one line from the TTY with echo off (raw mode, so the terminal echoes
 * nothing). The terminal mode is restored on every exit path: Enter, Ctrl-D, Ctrl-C, SIGINT, SIGTERM,
 * SIGHUP, an error and process exit.
 */
export function readTty(prompt: string, what = 'key'): Promise<string> {
  const stdin = process.stdin;
  return new Promise((resolve, reject) => {
    let restored = false;
    const restore = (): void => {
      if (restored) return;
      restored = true;
      try {
        stdin.setRawMode(false);
      } catch {
        // the terminal may be gone
      }
      stdin.pause();
    };
    const onExit = (): void => restore();
    const signalExit = (code: number) => (): void => {
      restore();
      try {
        process.stderr.write('\n');
      } catch {
        // nothing to tell
      }
      process.exit(code);
    };
    const onInt = signalExit(130);
    const onTerm = signalExit(143);
    const onHup = signalExit(129);
    const cleanup = (): void => {
      restore();
      stdin.removeListener('data', onData);
      stdin.removeListener('error', onError);
      stdin.removeListener('end', onEnd);
      process.removeListener('exit', onExit);
      process.removeListener('SIGINT', onInt);
      process.removeListener('SIGTERM', onTerm);
      process.removeListener('SIGHUP', onHup);
    };
    let bytes: number[] = [];
    const finish = (): void => {
      cleanup();
      try {
        process.stderr.write('\n');
      } catch {
        // nothing to tell
      }
      resolve(Buffer.from(bytes).toString('utf8'));
    };
    const onData = (d: Buffer): void => {
      for (const b of d) {
        if (b === 0x0d || b === 0x0a || b === 0x04) return finish(); // Enter, or Ctrl-D
        if (b === 0x03) return signalExit(130)(); // Ctrl-C arrives as a byte in raw mode
        if (b === 0x7f || b === 0x08) bytes.pop();
        else if (b === 0x15) bytes = []; // Ctrl-U
        else if (b >= 0x20) bytes.push(b);
        if (bytes.length > MAX_SECRET_BYTES) {
          cleanup();
          return reject(new Refusal(`input is too long to be a ${what}`));
        }
      }
    };
    const onError = (e: Error): void => {
      cleanup();
      reject(e);
    };
    const onEnd = (): void => finish();
    process.on('exit', onExit);
    process.on('SIGINT', onInt);
    process.on('SIGTERM', onTerm);
    process.on('SIGHUP', onHup);
    try {
      stdin.setRawMode(true); // echo is off before the prompt is written
      process.stderr.write(prompt);
    } catch (e) {
      cleanup();
      reject(e);
      return;
    }
    stdin.on('data', onData);
    stdin.on('error', onError);
    stdin.on('end', onEnd);
    stdin.resume();
  });
}

/** Creates a missing config dir recursively, each level it creates 0750 whatever the umask; dirs that exist keep their mode. */
export function ensureConfigDir(dir: string): void {
  const missing: string[] = [];
  let cur = dir;
  for (;;) {
    let st: fs.Stats | undefined;
    try {
      st = fs.statSync(cur);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') throw new Refusal(`cannot use ${dir} as the config dir (${code ?? 'error'} at ${cur})`);
    }
    if (st) {
      if (!st.isDirectory()) throw new Refusal(`cannot use ${dir} as the config dir: ${cur} is not a directory`);
      break;
    }
    missing.push(cur);
    const parent = path.dirname(cur);
    if (parent === cur) throw new Refusal(`cannot use ${dir} as the config dir`);
    cur = parent;
  }
  for (const d of missing.reverse()) {
    fs.mkdirSync(d, { mode: 0o750 });
    fs.chmodSync(d, 0o750);
  }
}
