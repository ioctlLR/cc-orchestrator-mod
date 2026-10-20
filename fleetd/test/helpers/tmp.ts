// tmpDir(): a fresh temp directory for the calling test, removed after that test.
//
// Called inside a running test, node:test's `after` attaches to that test (checked on
// Node 22: it holds across awaits), so the directory goes when the test ends. Called at
// file top level, it goes when the file's root test ends. Removal first makes every
// directory in the tree owner-writable, so a test that chmods a directory read-only
// (atomic-write's failure case) still cleans up.

import { after } from 'node:test';
import { chmodSync, lstatSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function makeWritable(dir: string): void {
  try {
    chmodSync(dir, 0o700);
  } catch {
    return;
  }
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (lstatSync(p).isDirectory()) makeWritable(p);
  }
}

export function removeTree(dir: string): void {
  makeWritable(dir);
  rmSync(dir, { recursive: true, force: true });
}

export function tmpDir(prefix = 'fleetd-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  after(() => removeTree(dir));
  return dir;
}
