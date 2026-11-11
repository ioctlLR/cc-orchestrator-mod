// merge-starter: the starter merge.json `fleet project add` drafts from the owner's checkout (STEP-5-PLAN owner todos;
// owner, 2026-11-06 01:18 and 01:29). Run on the owner's side, since fleetd never reads the checkout; fleetd checks
// it against MergeSchema and writes it only when the project has no merge.json.
//
// - target: the forge remote's default branch (`refs/remotes/<remote>/HEAD`), else the checkout's branch.
// - land: `pr` when the project has a GitHub remote, else `build` (merge then fast-forwards the target).
// - ecosystems: from the lock files at the top (and Gradle's wrapper at the top or under android/); inputs left
//   empty, so the bootstrap uses each ecosystem's own.
// - unit_test and build: an obvious command when one exists (npm's scripts, cargo, Gradle); otherwise a command
//   that fails naming the file to edit (MergeSchema needs build with land build; with land pr it is left out).
// - No CI checks, no build scripts, no network exceptions, approval `report`.

import fs from 'node:fs';
import path from 'node:path';

export interface StarterIn {
  /** The checkout's top, as readCheckout gives it. */
  top: string;
  /** The checkout's current branch. */
  branch: string;
  /** The forge remote's default branch, when there is one and it is known. */
  defaultBranch?: string;
  /** Whether the project has a GitHub (forge) remote. */
  forge: boolean;
  /** The project's merge.json path in fleet's config, for the placeholder's message. */
  mergeName: string;
}

const GRADLE = '"$FLEET_GRADLE" --offline';

function npmScripts(top: string): Record<string, unknown> {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(top, 'package.json'), 'utf8')) as { scripts?: unknown };
    return pkg.scripts !== null && typeof pkg.scripts === 'object' ? pkg.scripts as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

const todoOf = (field: string, mergeName: string): string => `echo 'no ${field} yet: set it in ${mergeName}' >&2; exit 1`;
const TODO = /^echo 'no \w+ yet: set it in [^']*' >&2; exit 1$/;

/** A merge.json command that is set: not absent, blank or still the starter's placeholder (those ask the engineer). */
export function isSetCommand(cmd: unknown): cmd is string {
  return typeof cmd === 'string' && cmd.trim() !== '' && !TODO.test(cmd.trim());
}

export function draftMerge(i: StarterIn): Record<string, unknown> {
  const todo = (field: string): string => todoOf(field, i.mergeName);
  const has = (f: string): boolean => fs.existsSync(path.join(i.top, f));
  const ecosystems: string[] = [];
  const tests: string[] = [];
  const builds: string[] = [];
  let gradleRoot: string | undefined;

  if (has('package.json')) {
    const scripts = npmScripts(i.top);
    const pm = has('pnpm-lock.yaml') ? 'pnpm' : has('package-lock.json') ? 'npm' : undefined;
    if (pm !== undefined) ecosystems.push(pm);
    const run = pm ?? 'npm';
    if (typeof scripts.test === 'string') tests.push(`${run} test`);
    if (typeof scripts.build === 'string') builds.push(`${run} run build`);
  }
  if (has('Cargo.lock')) {
    ecosystems.push('cargo');
    tests.push('cargo test --offline');
    builds.push('cargo build --offline');
  }
  if (has('uv.lock')) ecosystems.push('uv');
  else if (has('requirements.txt')) ecosystems.push('pip');
  for (const root of ['.', 'android']) {
    if (has(path.join(root, 'gradlew'))) { gradleRoot = root; break; }
  }
  if (gradleRoot !== undefined) {
    ecosystems.push('gradle');
    const cd = gradleRoot === '.' ? '' : `cd ${gradleRoot} && `;
    if (gradleRoot === '.') tests.push(`${GRADLE} testDebugUnitTest`);   // a web app's Android shell has no unit tests of its own
    builds.push(`${cd}${GRADLE} assembleDebug`);
  }

  return {
    target: i.forge && i.defaultBranch !== undefined ? i.defaultBranch : i.branch,
    unit_test: tests.length > 0 ? tests.join(' && ') : todo('unit_test'),
    ecosystems,
    inputs: [],
    build_scripts: [],
    network_exceptions: [],
    land: i.forge ? 'pr' : 'build',
    ...(builds.length > 0 ? { build: builds.join(' && ') } : i.forge ? {} : { build: todo('build') }),
    ...(gradleRoot !== undefined ? { gradle: { root: gradleRoot, tasks: ['assembleDebug'] } } : {}),
    ...(gradleRoot !== undefined ? { outputs: [path.posix.join(gradleRoot, 'app/build/outputs/apk/debug/*.apk')] } : {}),
    approval: 'report',
  };
}
