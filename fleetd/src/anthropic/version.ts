// Sub-item 4k: which `claude` fleetd runs (G442). The contract is in the header of
// test/daemon/wiring-anthropic.test.ts (V rules).
//
// At start fleetd runs `<claudeBin> --version` once, under an empty environment (no token, nothing inherited), and
// reads the first `<major>.<minor>.<patch>` of its stdout (2.1.318 prints `2.1.318 (Claude Code)`). Below
// MIN_CLAUDE_VERSION, or no version read (no binary, a failure, a timeout, unparsable output), Anthropic launches are
// refused with the engineer's issue VERSION_ISSUE_KEY; any version other than MEASURED_CLAUDE_VERSION is allowed and
// logged "re-check DESIGN §13". Never rejects.

import { spawn, type ChildProcess } from 'node:child_process';

/** The version every DESIGN §13 fact on the Anthropic line was measured on. */
export const MEASURED_CLAUDE_VERSION = '2.1.318';
/** Below this, Anthropic launches are refused. */
export const MIN_CLAUDE_VERSION = '2.1.318';
/** The engineer's issue when the version check refuses (standalone_key). */
export const VERSION_ISSUE_KEY = 'claude-version';
/** `--version` gets this long. */
export const VERSION_TIMEOUT_MS = 10_000;

export type ClaudeVersionCheck =
  | { ok: true; version: string; /** version === MEASURED_CLAUDE_VERSION */ measured: boolean }
  | { ok: false; version?: string; reason: string };

/** The first `<n>.<n>.<n>` in `out`, else undefined. */
export function parseClaudeVersion(out: string): string | undefined {
  return /(\d+)\.(\d+)\.(\d+)/.exec(out)?.[0];
}

/** < 0, 0, > 0 as a is below, equal to, above b (numeric per part). */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** At most this much of --version's stdout is kept. */
const OUT_MAX = 4096;

/** Runs `<bin> --version` under an empty environment (see the header). Never rejects. */
export async function checkClaudeVersion(bin: string, o: { timeoutMs?: number } = {}): Promise<ClaudeVersionCheck> {
  const timeoutMs = o.timeoutMs ?? VERSION_TIMEOUT_MS;
  const run = await new Promise<{ out: string; error?: string }>((resolve) => {
    let out = '';
    let done = false;
    const finish = (r: { out: string; error?: string }): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    let child: ChildProcess;
    try {
      // Its own process group, so a timeout ends whatever it started (a shell's children hold the pipe open).
      child = spawn(bin, ['--version'], { env: {}, stdio: ['ignore', 'pipe', 'ignore'], detached: true });
    } catch (e) {
      resolve({ out: '', error: `it could not be run (${e instanceof Error ? e.message : String(e)})` });
      return;
    }
    const timer = setTimeout(() => {
      try { if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ }
      child.stdout?.destroy();
      finish({ out, error: `it did not answer within ${timeoutMs} ms` });
    }, timeoutMs);
    child.stdout?.on('data', (b: Buffer) => { if (out.length < OUT_MAX) out += b.toString('utf8'); });
    child.on('error', (e) => finish({ out, error: `it could not be run (${(e as NodeJS.ErrnoException).code ?? e.message})` }));
    child.on('close', (code, signal) => {
      finish(code === 0 ? { out } : { out, error: `it exited ${code !== null ? `with status ${code}` : `on ${signal ?? 'a signal'}`}` });
    });
  });
  if (run.error !== undefined) return { ok: false, reason: `\`${bin} --version\` failed: ${run.error}` };
  const version = parseClaudeVersion(run.out);
  if (version === undefined) return { ok: false, reason: `\`${bin} --version\` printed no version` };
  if (compareVersions(version, MIN_CLAUDE_VERSION) < 0) {
    return {
      ok: false, version,
      reason: `claude ${version} at ${bin} is below ${MIN_CLAUDE_VERSION}, the version DESIGN §13's facts were measured on; update claude`,
    };
  }
  return { ok: true, version, measured: version === MEASURED_CLAUDE_VERSION };
}
