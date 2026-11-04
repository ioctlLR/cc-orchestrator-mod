// Sub-item 4k: which `claude` fleetd runs (G442). STUB: the types are the seam; nothing is implemented. The contract
// is in the header of test/daemon/wiring-anthropic.test.ts (V rules).
//
// At start fleetd runs `<claudeBin> --version` once, under an empty environment (no token, nothing inherited), and
// reads the first `<major>.<minor>.<patch>` of its stdout (2.1.318 prints `2.1.318 (Claude Code)`). Below
// MIN_CLAUDE_VERSION, or no version read (no binary, a failure, a timeout, unparsable output), Anthropic launches are
// refused with the engineer's issue VERSION_ISSUE_KEY; any version other than MEASURED_CLAUDE_VERSION is allowed and
// logged "re-check DESIGN §13". Never rejects.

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
export function parseClaudeVersion(_out: string): string | undefined {
  throw new Error('parseClaudeVersion: not implemented (4k stub)');
}

/** < 0, 0, > 0 as a is below, equal to, above b (numeric per part). */
export function compareVersions(_a: string, _b: string): number {
  throw new Error('compareVersions: not implemented (4k stub)');
}

/** Runs `<bin> --version` under an empty environment (see the header). Never rejects. */
export async function checkClaudeVersion(_bin: string, _o: { timeoutMs?: number } = {}): Promise<ClaudeVersionCheck> {
  throw new Error('checkClaudeVersion: not implemented (4k stub)');
}
