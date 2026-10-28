// The 9b worlds' config dir and scratch repo (STEP-2-PLAN §3 9b; G54, G60). Not a test file. Used by
// test/daemon/wiring.test.ts, test/integration/exit-run.int.test.ts and test/live/exit-run.live.test.ts.
//
// stackConfig(dir, o) writes a config dir fleetd can run the real templates from on this host:
//   - test/fixtures/config/stack/ (9a's copy of config.example plus accounts, endpoints, profiles, policy,
//     loops), without its projects/ (each world adds its own);
//   - accounts/owner.json unix_user := this process's user (a dev fleetd runs as the owner, G9);
//   - endpoints.json llama-router base_url := o.routerUrl, the monitor polling every o.pollMs (the live run
//     keeps the stack's cadence);
//   - scripted/ := test/fixtures/config/exit-run/scripted/ (G54: <config>/scripted/<type>.json; the loader
//     reads no such dir, so it is never a config error);
//   - router.key (0600) := o.key;
//   - o.flashOnly: implementer and fixer take the `flash` profile, so nothing launched past judge-tests can make
//     the router load another model (CLAUDE.md: no casual swaps; the exit run cancels there anyway, G60);
//   - o.projects: projects/<key>.json { account: owner, checkout } and, with `merge`, projects/<key>.merge.json.
//
// EXIT_MERGE is the plan's merge.json (9b "exit run") plus the three fields MergeSchema requires that the plan's
// list leaves out: build_scripts and network_exceptions (required arrays) and `build` (required with land build).

import { cpSync, chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { dirname, join } from 'node:path';
import type { CitationGroup } from '../../src/domain.ts';

export const STACK_CONFIG = join(import.meta.dirname, '..', 'fixtures', 'config', 'stack');
export const SCRIPTED_DIR = join(import.meta.dirname, '..', 'fixtures', 'config', 'exit-run', 'scripted');
export const FACT_SHEET = join(SCRIPTED_DIR, 'fact-sheet.md');
export const FLASH = 'Qwen3.8-Flash-Next';
export const IMPLEMENT_MODEL = 'Qwen3.6-35B-A3B';
export const FIX_MODEL = 'Qwen3.8-27B';

export const EXIT_MERGE = {
  target: 'main', unit_test: 'node --test', ecosystems: [], inputs: [], build_scripts: [], network_exceptions: [],
  land: 'build', build: 'node --test', approval: 'report',
} as const;

/** The scratch repo: a tiny ESM module and its node --test unit test (G60). Line numbers are the fact sheet's. */
export const SCRATCH_FILES: Record<string, string> = {
  'src/add.mjs': 'export function add(a, b) {\n  return a + b;\n}\n',
  'test/add.test.mjs': [
    "import { test } from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { add } from '../src/add.mjs';",
    '',
    "test('add adds', () => {",
    '  assert.equal(add(2, 3), 5);',
    '});',
    '',
  ].join('\n'),
};

/** The card: create_task's input for `software` (input name `card`, a citation list). */
export const CARD: CitationGroup[] = [{
  header: 'The card: add sub(a, b) to src/add.mjs, returning a - b, with tests',
  citations: [{ path: 'src/add.mjs', lines: [[1, 3]], note: 'add() is the pattern to follow' }],
}];

/** The file the scripted test-writer writes, in its two attempts (before and after judge-tests' send-back). */
export const TEST_FILE = 'test/sub.test.mjs';
const testFile = (cases: string[]): string => [
  "import { test } from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import { sub } from '../src/add.mjs';",
  '',
  ...cases,
  '',
].join('\n');
export const TEST_V1 = testFile(["test('sub subtracts', () => {", '  assert.equal(sub(5, 3), 2);', '});']);
export const TEST_V2 = testFile([
  "test('sub subtracts', () => {", '  assert.equal(sub(5, 3), 2);', '});',
  "test('sub can go negative', () => {", '  assert.equal(sub(3, 5), -2);', '});',
]);
export const lineCount = (s: string): number => s.split('\n').length - (s.endsWith('\n') ? 1 : 0);

/** The test-writer's prompt's first line: how a scripted router tells the test-writer's requests from others'. */
export const TEST_WRITER_MARK = 'Write tests for the card from the card and the fact sheet alone.';

export interface StackConfigOpts {
  routerUrl: string;
  key: string;
  /** The monitor's poll interval; undefined keeps the stack's. */
  pollMs?: number;
  flashOnly?: boolean;
  projects?: Record<string, { checkout: string; merge?: Record<string, unknown> }>;
}

const readJson = (file: string): Record<string, any> => JSON.parse(readFileSync(file, 'utf8'));
const writeJson = (file: string, v: unknown): void => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(v, null, 2)}\n`);
};

export function stackConfig(dir: string, o: StackConfigOpts): string {
  mkdirSync(dir, { recursive: true });
  cpSync(STACK_CONFIG, dir, { recursive: true });
  rmSync(join(dir, 'projects'), { recursive: true, force: true });

  const owner = readJson(join(dir, 'accounts', 'owner.json'));
  owner.unix_user = os.userInfo().username;
  writeJson(join(dir, 'accounts', 'owner.json'), owner);

  const endpoints = readJson(join(dir, 'endpoints.json'));
  endpoints['llama-router'].base_url = o.routerUrl;
  if (o.pollMs !== undefined) endpoints['llama-router'].monitor = { router_poll_ms: o.pollMs, status_poll_ms: o.pollMs, down_after: 2 };
  writeJson(join(dir, 'endpoints.json'), endpoints);

  if (o.flashOnly) {
    for (const t of ['implementer', 'fixer']) {
      const a = readJson(join(dir, 'agents', `${t}.json`));
      a.profile = 'flash';
      writeJson(join(dir, 'agents', `${t}.json`), a);
    }
  }

  cpSync(SCRIPTED_DIR, join(dir, 'scripted'), { recursive: true });
  for (const [key, p] of Object.entries(o.projects ?? {})) {
    writeJson(join(dir, 'projects', `${key}.json`), { account: 'owner', checkout: p.checkout });
    if (p.merge) writeJson(join(dir, 'projects', `${key}.merge.json`), p.merge);
  }

  const keyFile = join(dir, 'router.key');
  writeFileSync(keyFile, `${o.key}\n`, { mode: 0o600 });
  chmodSync(keyFile, 0o600);
  return dir;
}
