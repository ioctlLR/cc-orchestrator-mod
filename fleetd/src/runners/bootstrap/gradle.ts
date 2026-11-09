// The Gradle driver (DESIGN §15 D-P10; D-P10-PLAN.md "The Gradle ecosystem", "The build environment",
// "Keystore"; rulings R1, R3, R5 of 2026-11-08). The rules are pinned in test/runners/bootstrap/gradle.test.ts.
//
// - fetch, net line, three steps. fetch-dist (fleet's own script, no repo code): the distribution the wrapper
//   properties name, only from services.gradle.org, checked against distributionSha256Sum when the file has
//   one, unpacked to <cache>/dist/<name>; its GitHub redirect hosts are this step's only (Step.hosts), never
//   the build scripts'. fetch: that distribution's bin/gradle (never the repo's wrapper jar) with
//   GRADLE_USER_HOME in the cache, running merge.json's gradle.tasks, so plugins and dependencies land in the
//   cache. This runs the repo's build scripts with only `allow` reachable (R1). Java ignores HTTPS_PROXY, so
//   the step hands the net line's proxy to every JVM through JAVA_TOOL_OPTIONS. fetch-snapshot copies
//   caches/modules-2 into <cache>/ro as Gradle documents for GRADLE_RO_DEP_CACHE.
// - preflight (R1): a build file changed against merge.json's target is a `config` finding: an ask.
// - policy: a maven repository URL a build file declares outside `allow` is an `index` finding. R5 (v1): the
//   snapshot step reports the coordinates added and removed; nothing is judged on them.
// - build: nothing. The project's build is land's and the pre-judge's, offline, through gradleRun().

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { MergeConfig } from '../../config/types.ts';
import type { Paths } from '../../daemon/paths.ts';
import { DEFAULT_PATH } from '../run.ts';
import type { EcoCtx, Ecosystem, PolicyFinding, Step, Tools } from './eco.ts';
import { readText, within } from './util.ts';

export const GRADLE_ALLOW: readonly string[] = [
  'dl.google.com:443', 'maven.google.com:443', 'repo.maven.apache.org:443', 'repo1.maven.org:443',
  'plugins.gradle.org:443', 'plugins-artifacts.gradle.org:443', 'services.gradle.org:443', 'downloads.gradle.org:443',
];
/** fetch-dist's extra hosts: services.gradle.org redirects to GitHub release assets. */
export const DIST_HOSTS: readonly string[] = ['github.com:443', 'release-assets.githubusercontent.com:443', 'objects.githubusercontent.com:443'];
const HOSTS = new Set(GRADLE_ALLOW.map((h) => h.replace(/:443$/, '')));
const WRAPPER_PROPS = 'gradle/wrapper/gradle-wrapper.properties';
const SKIP_DIRS = new Set(['build', '.gradle', 'node_modules', '.git']);

/** The files R1's ask watches: they run code in the fetch. */
export function isBuildFile(rel: string): boolean {
  const base = path.posix.basename(rel);
  return /\.gradle(\.kts)?$/.test(base) || ['libs.versions.toml', 'gradle-wrapper.properties', 'gradle-wrapper.jar', 'gradlew', 'gradle.properties'].includes(base);
}

const rootOf = (m: MergeConfig) => m.gradle?.root ?? '.';

/** The cache's layout: the warm GRADLE_USER_HOME, the read-only dependency cache, the warm run's Android home. */
export function gradleCache(cache: string): { home: string; ro: string; androidUser: string; dist: string } {
  return { home: path.join(cache, 'home'), ro: path.join(cache, 'ro'), androidUser: path.join(cache, 'android-user'), dist: path.join(cache, 'dist') };
}

/** The distribution the wrapper properties name; throws unless it is an official one from services.gradle.org. */
export function wrapperDist(worktree: string, merge: MergeConfig): { url: string; name: string; sha256: string } {
  const props = readText(path.join(worktree, rootOf(merge), WRAPPER_PROPS));
  if (props === undefined) throw new Error(`no ${path.posix.join(rootOf(merge), WRAPPER_PROPS)}`);
  const get = (k: string) => new RegExp(`^${k}=(.*)$`, 'm').exec(props)?.[1]?.trim().replace(/\\:/g, ':');
  const url = get('distributionUrl') ?? '';
  const m = /^https:\/\/services\.gradle\.org\/distributions\/(gradle-[0-9][0-9A-Za-z.-]*-(?:bin|all))\.zip$/.exec(url);
  if (m === null) throw new Error(`the wrapper's distributionUrl ${JSON.stringify(url)} is not an official Gradle distribution`);
  const sha256 = get('distributionSha256Sum') ?? '';
  if (sha256 !== '' && !/^[0-9a-f]{64}$/.test(sha256)) throw new Error('the wrapper\'s distributionSha256Sum is not a sha256');
  return { url, name: m[1]!, sha256 };
}

/** A Capacitor project's web dir: capacitor.config's webDir, default `www`. The CLI copies it before it writes
 * the Gradle files a fresh worktree lacks, so the fetch needs one (a placeholder when it is not built). */
export function capacitorWebDir(worktree: string): string | undefined {
  const names = ['capacitor.config.json', 'capacitor.config.ts', 'capacitor.config.js'];
  const name = names.find((n) => fs.existsSync(path.join(worktree, n)));
  if (name === undefined) return undefined;
  // shortcut: a webDir string literal in a .ts/.js config, not the evaluated config; a computed one gets `www`.
  const m = /["']?webDir["']?\s*:\s*["']([^"']+)["']/.exec(readText(path.join(worktree, name)) ?? '');
  const dir = path.posix.normalize(m?.[1] ?? 'www');
  if (path.posix.isAbsolute(dir) || dir === '.' || dir.startsWith('..')) throw new Error(`${name}'s webDir ${JSON.stringify(dir)} is not inside the project`);
  return dir;
}

/** The step that generates Capacitor's gitignored Gradle files (capacitor-cordova-android-plugins/,
 * cordova.variables.gradle) with the npm bootstrap's own CLI, before the fetch configures the project. A web dir it
 * had to make is a placeholder, removed afterwards with what the CLI copied of it. No package script runs. */
function capacitorStep(c: EcoCtx, root: string): Step | undefined {
  const webDir = capacitorWebDir(c.worktree);
  if (webDir === undefined || !fs.existsSync(path.join(c.worktree, root, 'capacitor.settings.gradle'))) return undefined;
  const cli = path.join(c.worktree, 'node_modules/@capacitor/cli/bin/capacitor');
  if (!fs.existsSync(cli)) throw new Error('a Capacitor project: list npm before gradle in merge.json\'s ecosystems (no node_modules/@capacitor/cli)');
  if (c.tools.node === undefined) throw new Error('gradle: the fleet has no node for the Capacitor CLI');
  // $1 node, $2 the CLI, $3 the web dir, $4 the Gradle root.
  // ph=dir: the web dir was made here, removed whole; ph=file: only its index.html was (a partial build is kept).
  const script = 'set -eu; ph=0; if [ ! -e "$3" ]; then mkdir -p "$3"; : > "$3/index.html"; ph=dir; '
    + 'elif [ ! -e "$3/index.html" ]; then : > "$3/index.html"; ph=file; fi; '
    + 'mkdir -p "$4/app/src/main/assets"; rc=0; "$1" "$2" sync android || rc=$?; '
    + 'if [ $ph = dir ]; then rm -rf "$3"; elif [ $ph = file ]; then rm -f "$3/index.html"; fi; '
    + 'if [ $ph != 0 ]; then rm -rf "$4/app/src/main/assets/public"; fi; exit $rc';
  // Offline (the script line): the CLI is downloaded code (D-P4).
  return { name: 'fetch-capacitor', argv: ['/bin/sh', '-c', script, 'sh', c.tools.node, cli, webDir, root], env: {}, offline: true };
}

function need(t: Tools): { java: string; javaHome: string; sdk: string } {
  if (t.java === undefined) throw new Error('gradle: the fleet has no Java 21');
  if (t.androidSdk === undefined) throw new Error('gradle: the fleet has no Android SDK');
  return { java: t.java, javaHome: path.dirname(path.dirname(t.java)), sdk: t.androidSdk };
}

/** Build files under the Gradle root, repo-relative, skipping outputs and caches. */
function buildFiles(worktree: string, root: string): string[] {
  const out: string[] = [];
  const walk = (rel: string, depth: number): void => {
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(path.join(worktree, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const r = path.posix.join(rel, e.name);
      if (e.isDirectory() && depth < 3 && !SKIP_DIRS.has(e.name)) walk(r, depth + 1);
      else if (e.isFile() && /\.gradle(\.kts)?$/.test(e.name)) out.push(r);
    }
  };
  walk(root, 0);
  return out.sort();
}

/** Repository URLs a build file declares: `maven { url = uri("…") }`, `maven { url '…' }`, `maven("…")`. */
export function declaredRepos(src: string): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(/maven\s*\{[^}]*?\burl\s*(?:=\s*)?\(?\s*(?:uri\s*\(\s*)?["']([^"']+)["']/g)) out.push(m[1]!);
  for (const m of src.matchAll(/maven\s*\(\s*(?:url\s*=\s*)?["']([^"']+)["']/g)) out.push(m[1]!);
  return out;
}

export const gradle: Ecosystem = {
  name: 'gradle',
  allow: GRADLE_ALLOW,
  // shortcut: the usual two shapes (root, Capacitor's android/); merge.json's `inputs` covers any other.
  inputs: ['settings.gradle', 'settings.gradle.kts', 'build.gradle', 'build.gradle.kts', 'app/build.gradle', 'app/build.gradle.kts',
    'gradle/libs.versions.toml', WRAPPER_PROPS, 'android/settings.gradle', 'android/build.gradle', 'android/app/build.gradle',
    'android/variables.gradle', `android/${WRAPPER_PROPS}`],
  lockfiles: [],
  tools: ['java', 'androidSdk', 'node'],   // node: Capacitor's CLI (fetch-capacitor); always the fleet's own

  detect: (wt) => ['settings.gradle', 'settings.gradle.kts', 'android/settings.gradle', 'android/settings.gradle.kts'].some((f) => fs.existsSync(path.join(wt, f))),

  resolve: () => [],

  fetch(c): Step[] {
    const { javaHome, sdk } = need(c.tools);
    const root = rootOf(c.merge);
    const dir = path.join(c.worktree, root);
    if (!within(dir, c.worktree)) throw new Error(`gradle.root ${root} is outside the worktree`);
    const l = gradleCache(c.cache);
    const tasks = c.merge.gradle?.tasks ?? ['assembleDebug'];
    const d = wrapperDist(c.worktree, c.merge);
    const distDir = path.join(l.dist, d.name);
    // $1 url, $2 the dist dir, $3 the sha256 or ''. Done once per distribution ($2.ok).
    const getDist = 'set -eu; [ -f "$2.ok" ] && exit 0; rm -rf "$2.tmp" "$2"; mkdir -p "$2.tmp"; '
      + 'curl -fsSL --proto =https --proto-redir =https -o "$2.tmp/d.zip" "$1"; '
      + 'if [ -n "$3" ]; then echo "$3  $2.tmp/d.zip" | sha256sum -c --quiet -; fi; '
      + 'unzip -q "$2.tmp/d.zip" -d "$2"; rm -rf "$2.tmp"; touch "$2.ok"';
    // $1 the dist dir; the rest gradle's args. The proxy is 127.0.0.1:<port> from the net line's HTTPS_PROXY.
    const warm = 'p=${HTTPS_PROXY##*:}; JAVA_TOOL_OPTIONS="-Dhttps.proxyHost=127.0.0.1 -Dhttps.proxyPort=$p -Dhttp.proxyHost=127.0.0.1 -Dhttp.proxyPort=$p"; '
      + 'export JAVA_TOOL_OPTIONS; d=$1; shift; exec "$d"/*/bin/gradle "$@"';
    // R5 (owner, 2026-11-08: option 1, a report only): the coordinates added and removed since the last snapshot,
    // `group:name:version` from modules-2's files-2.1/<group>/<name>/<version>, printed into this step's report.
    const snapshot = 'set -eu; export LC_ALL=C; '
      + 'list() { if [ -d "$1/modules-2/files-2.1" ]; then (cd "$1/modules-2/files-2.1" && find . -mindepth 3 -maxdepth 3 -type d | sed "s|^\\./||; s|/|:|g" | sort); fi; }; '
      + 'rm -rf "$2.new"; mkdir -p "$2.new"; cp -a "$1/caches/modules-2" "$2.new/"; '
      + 'find "$2.new" -name "*.lock" -delete; rm -f "$2.new/modules-2/gc.properties"; '
      + 'had=0; if [ -d "$2" ]; then had=1; fi; list "$2" > "$2.before"; list "$2.new" > "$2.after"; chmod -R a-w "$2.new"; '
      + 'if [ -d "$2" ]; then chmod -R u+w "$2"; rm -rf "$2"; fi; mv "$2.new" "$2"; '
      + 'if [ $had = 0 ]; then echo "gradle dependencies: first snapshot, $(wc -l < "$2.after") coordinates"; '
      + 'else echo "gradle dependencies added:"; comm -13 "$2.before" "$2.after" | sed "s/^/  + /"; '
      + 'echo "gradle dependencies removed:"; comm -23 "$2.before" "$2.after" | sed "s/^/  - /"; fi; rm -f "$2.before" "$2.after"';
    const cap = capacitorStep(c, root);
    return [
      ...(cap === undefined ? [] : [cap]),
      { name: 'fetch-dist', argv: ['/bin/sh', '-c', getDist, 'sh', d.url, distDir, d.sha256], env: {}, hosts: [...DIST_HOSTS] },
      {
        name: 'fetch', argv: ['/bin/sh', '-c', warm, 'sh', distDir, '--no-daemon', '-p', dir, '-g', l.home, ...tasks],
        env: { JAVA_HOME: javaHome, ANDROID_HOME: sdk, ANDROID_USER_HOME: l.androidUser, GRADLE_OPTS: '-Dorg.gradle.daemon=false' },
      },
      { name: 'fetch-snapshot', argv: ['/bin/sh', '-c', snapshot, 'sh', l.home, l.ro], env: {} },
    ];
  },

  build: () => [],

  readOnlyCache: (c) => ({ tmpfs: [], ro: [c.cache] }),

  // R1: an ask when a fleet branch changed a build file against the merge target (uncommitted changes count).
  async preflight(c) {
    const root = rootOf(c.merge);
    const r = spawnSync('/usr/bin/git', ['-C', c.worktree, 'diff', '--name-only', '-z', `refs/heads/${c.merge.target}`, '--', root],
      { encoding: 'utf8', env: { PATH: DEFAULT_PATH }, timeout: 30_000 });
    if (r.status !== 0) {
      return [{ kind: 'config', package: 'build files', detail: `fleetd could not compare the Gradle build files with ${c.merge.target}: ${(r.stderr ?? r.error?.message ?? '').trim()}` }];
    }
    return r.stdout.split('\0').filter((f) => f !== '' && isBuildFile(f)).map((f): PolicyFinding => ({
      kind: 'config', package: f, detail: `${f} differs from ${c.merge.target}; the Gradle fetch runs it with network to the package hosts`,
    }));
  },

  async policy(c) {
    const out: PolicyFinding[] = [];
    for (const f of buildFiles(c.worktree, rootOf(c.merge))) {
      for (const url of declaredRepos(readText(path.join(c.worktree, f)) ?? '')) {
        let host: string | undefined;
        try {
          const u = new URL(url);
          host = u.protocol === 'https:' ? u.hostname : undefined;
        } catch {
          host = undefined;
        }
        if (host === undefined || !HOSTS.has(host)) out.push({ kind: 'index', package: url, detail: `${f} declares the repository ${url}, outside the fleet's package hosts` });
      }
    }
    return out;
  },
};

/** The fleet-wide debug keystore (R3), made once with the standard debug parameters. */
export function ensureKeystore(configDir: string, tools: Tools): string {
  const file = path.join(configDir, 'android', 'debug.keystore');
  if (fs.existsSync(file)) return file;
  const java = tools.java;
  if (java === undefined) throw new Error('gradle: the fleet has no Java 21 for keytool');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  const r = spawnSync(path.join(path.dirname(java), 'keytool'), ['-genkeypair', '-keystore', tmp, '-storepass', 'android', '-keypass', 'android',
    '-alias', 'androiddebugkey', '-keyalg', 'RSA', '-keysize', '2048', '-validity', '10000', '-dname', 'CN=Android Debug,O=Android,C=US'],
  { encoding: 'utf8', env: { PATH: DEFAULT_PATH }, timeout: 60_000 });
  if (r.status !== 0) {
    fs.rmSync(tmp, { force: true });
    throw new Error(`keytool failed: ${(r.stderr ?? r.error?.message ?? '').trim()}`);
  }
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  return file;
}

/** The fetched distribution's `bin/gradle` for the wrapper the worktree names, or undefined. */
export function distGradle(cache: string, worktree: string, merge: MergeConfig): string | undefined {
  let name: string;
  try {
    name = wrapperDist(worktree, merge).name;
  } catch {
    return undefined;
  }
  const dir = path.join(gradleCache(cache).dist, name);
  if (!fs.existsSync(`${dir}.ok`)) return undefined;
  for (const top of fs.readdirSync(dir)) {
    const bin = path.join(dir, top, 'bin', 'gradle');
    if (fs.existsSync(bin)) return bin;
  }
  return undefined;
}

/**
 * The offline build environment for land and the pre-judge (D-P10-PLAN "The build environment"): `gradle` on
 * PATH is the warmed distribution, the dependency cache read-only, a fresh GRADLE_USER_HOME and Android home in
 * `scratch` (AGP 9 writes a lock beside the keystore, so the Android home is writable and holds a copy).
 * The caller makes nothing else rw and removes `scratch` after the run. Throws when the bootstrap has not warmed.
 */
export function gradleRun(o: { cache: string; worktree: string; merge: MergeConfig; tools: Tools; keystore: string; scratch: string }):
  { env: Record<string, string>; ro: string[]; rw: string[] } {
  const { java, javaHome, sdk } = need(o.tools);
  const bin = distGradle(o.cache, o.worktree, o.merge);
  if (bin === undefined) throw new Error('gradle: no warmed distribution for this wrapper; the bootstrap has not fetched it');
  const androidUser = path.join(o.scratch, 'android-user');
  const home = path.join(o.scratch, 'gradle-home');
  fs.mkdirSync(androidUser, { recursive: true, mode: 0o700 });
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.copyFileSync(o.keystore, path.join(androidUser, 'debug.keystore'));
  return {
    env: {
      JAVA_HOME: javaHome, ANDROID_HOME: sdk, ANDROID_USER_HOME: androidUser, GRADLE_USER_HOME: home,
      GRADLE_RO_DEP_CACHE: gradleCache(o.cache).ro, GRADLE_OPTS: '-Dorg.gradle.daemon=false',
      // ESA jobs cannot set PATH (ESA refuses it), so the binary is named here too: `"$FLEET_GRADLE" --offline …`.
      FLEET_GRADLE: bin,
      PATH: [path.dirname(bin), path.dirname(java), DEFAULT_PATH].join(':'),
    },
    ro: [o.cache],
    rw: [o.scratch],
  };
}

/**
 * gradleRun for a script run or ESA job of `key`'s project when its merge.json lists gradle, else nothing: the
 * cache is the bootstrap's (<paths.pkg>/<key>/gradle), the scratch `scratch` (default
 * <paths.tasks>/<task>/gradle-scratch). `done` removes the scratch.
 */
export function gradleSpec(o: { paths: Pick<Paths, 'pkg' | 'tasks' | 'configDir'>; key: string; merge: MergeConfig; worktree: string; tools: Tools; task: number; scratch?: string }):
  { env: Record<string, string>; ro: string[]; rw: string[]; done: () => void } | undefined {
  if (!o.merge.ecosystems.includes('gradle')) return undefined;
  const scratch = o.scratch ?? path.join(o.paths.tasks, String(o.task), 'gradle-scratch');
  fs.rmSync(scratch, { recursive: true, force: true });
  const run = gradleRun({
    cache: path.join(o.paths.pkg, ...o.key.split('/'), 'gradle'), worktree: o.worktree, merge: o.merge, tools: o.tools,
    keystore: ensureKeystore(o.paths.configDir, o.tools), scratch,
  });
  return { ...run, done: () => fs.rmSync(scratch, { recursive: true, force: true }) };
}
