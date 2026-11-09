// D-P10, the Gradle driver and the offline build environment (D-P10-PLAN.md "The Gradle ecosystem", "The build
// environment", "Keystore"; rulings R1, R3, R5 of 2026-11-08). Pure except preflight (real git) and the keystore
// (real keytool, skipped without Java 21).
//
// Rules pinned here:
//   - allow is the plan's package hosts, nothing else; tools java and androidSdk; resolve and build are empty.
//   - fetch: fetch-dist (fleet's script, the GitHub redirect hosts as its own Step.hosts) gets the official
//     distribution the wrapper names, sha-checked when the properties carry one; a distributionUrl elsewhere
//     fails the step list. Then that distribution's bin/gradle (never the repo's wrapper), `-p <root>` and
//     `-g <cache>/home`, merge.json's gradle.tasks (default assembleDebug), no extra hosts; JAVA_TOOL_OPTIONS
//     from the net line's HTTPS_PROXY (Java ignores it); then a snapshot step copying caches/modules-2 to
//     <cache>/ro, locks removed, read-only.
//   - preflight (R1): each build file that differs from refs/heads/<target> (committed or not) is a `config`
//     finding; other files are not; a failed comparison is one finding (an ask, never a silent pass).
//   - policy (R5 v1): a maven repository URL outside the package hosts is an `index` finding.
//   - gradleRun: PATH has the warmed dist's bin first; the dep cache read-only, a fresh GRADLE_USER_HOME and a
//     writable Android home holding a copy of the keystore, both in scratch; throws before the bootstrap warmed.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { MergeConfig } from '../../../src/config/types.ts';
import type { EcoCtx } from '../../../src/runners/bootstrap/eco.ts';
import { DIST_HOSTS, capacitorWebDir, GRADLE_ALLOW, declaredRepos, ensureKeystore, gradle, gradleRun, isBuildFile } from '../../../src/runners/bootstrap/gradle.ts';
import { JAVA21 } from '../../../src/daemon/tools.ts';
import { commit, scaf, sh } from '../../helpers/git-repo.ts';
import { tmpDir } from '../../helpers/tmp.ts';

const TOOLS = { java: '/usr/lib/jvm/java-21/bin/java', androidSdk: '/opt/android-sdk' };
const MERGE: MergeConfig = {
  target: 'main', unit_test: 'gradle --offline testDebugUnitTest', ecosystems: ['gradle'], inputs: [], build_scripts: [], network_exceptions: [],
  land: 'pr', approval: 'report',
};
const PROPS = 'distributionUrl=https\\://services.gradle.org/distributions/gradle-9.6.1-bin.zip\n';

function ctx(merge: Partial<MergeConfig> = {}, worktree?: string, props = PROPS): EcoCtx {
  const root = fs.realpathSync(tmpDir('fleetd-gradle-'));
  const wt = worktree ?? path.join(root, 'wt');
  fs.mkdirSync(wt, { recursive: true });
  const wp = path.join(wt, merge.gradle?.root ?? '.', 'gradle', 'wrapper', 'gradle-wrapper.properties');
  if (worktree === undefined) { fs.mkdirSync(path.dirname(wp), { recursive: true }); fs.writeFileSync(wp, props); }
  return {
    worktree: wt, cache: path.join(root, 'pkg', 'gradle'), findLinks: path.join(root, 'fl'), tools: { ...TOOLS },
    merge: { ...MERGE, ...merge }, minReleaseAgeDays: 7, now: 0,
  };
}

describe('gradle: constants and steps', () => {
  it('allows only the package hosts and needs Java and the SDK', () => {
    assert.ok(GRADLE_ALLOW.every((h) => h.endsWith(':443')));
    assert.ok(GRADLE_ALLOW.includes('maven.google.com:443') && GRADLE_ALLOW.includes('services.gradle.org:443'));
    assert.deepEqual([...gradle.tools], ['java', 'androidSdk', 'node']);
    const c = ctx();
    assert.deepEqual(gradle.resolve(c), []);
    assert.deepEqual(gradle.build(c), []);
  });

  it('fetch runs the wrapper in the Gradle root with the cache as GRADLE_USER_HOME, then snapshots modules-2', () => {
    const c = ctx({ gradle: { root: 'android', tasks: ['assembleDebug', 'lintDebug'] } });
    const [dist, warm, snap] = gradle.fetch(c);
    assert.equal(dist!.name, 'fetch-dist');
    assert.deepEqual(dist!.hosts, [...DIST_HOSTS], 'the GitHub hosts are the download step\'s only');
    assert.deepEqual(dist!.argv.slice(3), ['sh', 'https://services.gradle.org/distributions/gradle-9.6.1-bin.zip', path.join(c.cache, 'dist', 'gradle-9.6.1-bin'), '']);
    assert.equal(warm!.hosts, undefined, 'the build scripts get only allow');
    assert.equal(warm!.argv[0], '/bin/sh');
    assert.match(warm!.argv[2]!, /exec "\$d"\/\*\/bin\/gradle/, 'the fetched distribution, not the repo wrapper');
    assert.match(warm!.argv[2]!, /JAVA_TOOL_OPTIONS=.*https\.proxyHost=127\.0\.0\.1.*\$\{HTTPS_PROXY##\*:\}|HTTPS_PROXY##\*:/s);
    const args = warm!.argv.slice(4);
    assert.equal(args[0], path.join(c.cache, 'dist', 'gradle-9.6.1-bin'));
    assert.deepEqual(args.slice(1), ['--no-daemon', '-p', path.join(c.worktree, 'android'), '-g', path.join(c.cache, 'home'), 'assembleDebug', 'lintDebug']);
    assert.equal(warm!.env.JAVA_HOME, '/usr/lib/jvm/java-21');
    assert.equal(warm!.env.ANDROID_HOME, '/opt/android-sdk');
    assert.ok(warm!.env.ANDROID_USER_HOME!.startsWith(c.cache));
    assert.ok(!Object.keys(warm!.env).some((k) => /proxy/i.test(k)), 'the net line sets the proxy itself');
    assert.equal(snap!.name, 'fetch-snapshot');
    assert.deepEqual(snap!.argv.slice(3), ['sh', path.join(c.cache, 'home'), path.join(c.cache, 'ro')]);
  });

  it('a distributionUrl other than services.gradle.org, or a bad sha, fails; a sha is passed on', () => {
    for (const bad of ['distributionUrl=https\\://evil.example/gradle-9.6.1-bin.zip\n', 'distributionUrl=http\\://services.gradle.org/distributions/gradle-9.6.1-bin.zip\n',
      `${PROPS}distributionSha256Sum=xyz\n`, '']) {
      assert.throws(() => gradle.fetch(ctx({}, undefined, bad)), /distribution|wrapper/, bad);
    }
    const sha = 'a'.repeat(64);
    assert.equal(gradle.fetch(ctx({}, undefined, `${PROPS}distributionSha256Sum=${sha}\n`))[0]!.argv[6], sha);
  });

  it('fetch defaults to the repo root and assembleDebug', () => {
    const c = ctx();
    const args = gradle.fetch(c)[1]!.argv.slice(4);
    assert.deepEqual(args.slice(-1), ['assembleDebug']);
    assert.equal(args[3], c.worktree);
  });

  describe('a Capacitor project (pipeline 26, 2026-11-09)', () => {
    // A fresh worktree lacks the gitignored capacitor-cordova-android-plugins/ the Gradle build applies.
    const capacitor = (o: { cli?: boolean; config?: string } = {}): EcoCtx => {
      const c = ctx({ ecosystems: ['npm', 'gradle'], gradle: { root: 'android', tasks: ['assembleDebug'] } });
      fs.writeFileSync(path.join(c.worktree, 'capacitor.config.json'), o.config ?? '{ "appId": "x", "webDir": "dist" }');
      fs.writeFileSync(path.join(c.worktree, 'android', 'capacitor.settings.gradle'), '');
      if (o.cli !== false) {
        const cli = path.join(c.worktree, 'node_modules/@capacitor/cli/bin/capacitor');
        fs.mkdirSync(path.dirname(cli), { recursive: true });
        // The real CLI's needs: the web dir's index.html (its copy), then it writes the plugins dir (its update).
        fs.writeFileSync(cli, `const fs = require('fs');
if (process.argv.slice(2).join(' ') !== 'sync android') process.exit(3);
if (!fs.existsSync('dist/index.html')) { console.error('Could not find the web assets directory: ./dist.'); process.exit(1); }
fs.mkdirSync('android/app/src/main/assets/public', { recursive: true });
fs.mkdirSync('android/capacitor-cordova-android-plugins', { recursive: true });
fs.writeFileSync('android/capacitor-cordova-android-plugins/cordova.variables.gradle', '');`);
      }
      c.tools.node = process.execPath;
      return c;
    };

    it('generates the plugins dir before the fetch, and removes the placeholder web dir', () => {
      const c = capacitor();
      const steps = gradle.fetch(c);
      assert.deepEqual(steps.map((s) => s.name), ['fetch-capacitor', 'fetch-dist', 'fetch', 'fetch-snapshot']);
      const cap = steps[0]!;
      assert.equal(cap.hosts, undefined);
      assert.equal(cap.offline, true, 'downloaded code: the script line, never the net line (D-P4)');
      const r = spawnSync(cap.argv[0]!, cap.argv.slice(1), { cwd: c.worktree, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      assert.ok(fs.existsSync(path.join(c.worktree, 'android/capacitor-cordova-android-plugins/cordova.variables.gradle')));
      assert.ok(!fs.existsSync(path.join(c.worktree, 'dist')), 'the placeholder is gone');
      assert.ok(!fs.existsSync(path.join(c.worktree, 'android/app/src/main/assets/public')), 'and its copy');
    });

    it('a built web dir is kept, and a CLI failure fails the step', () => {
      const c = capacitor();
      fs.mkdirSync(path.join(c.worktree, 'dist'));
      fs.writeFileSync(path.join(c.worktree, 'dist/index.html'), 'real');
      const cap = gradle.fetch(c)[0]!;
      assert.equal(spawnSync(cap.argv[0]!, cap.argv.slice(1), { cwd: c.worktree }).status, 0);
      assert.equal(fs.readFileSync(path.join(c.worktree, 'dist/index.html'), 'utf8'), 'real');
      fs.writeFileSync(path.join(c.worktree, 'node_modules/@capacitor/cli/bin/capacitor'), 'process.exit(4)');
      fs.rmSync(path.join(c.worktree, 'dist'), { recursive: true });
      const r = spawnSync(cap.argv[0]!, cap.argv.slice(1), { cwd: c.worktree });
      assert.equal(r.status, 4);
      assert.ok(!fs.existsSync(path.join(c.worktree, 'dist')), 'the placeholder is removed on failure too');
    });

    it('a web dir without index.html (a partial build) keeps its files; only the placeholder file goes', () => {
      const c = capacitor();
      fs.mkdirSync(path.join(c.worktree, 'dist'));
      fs.writeFileSync(path.join(c.worktree, 'dist/app.js'), 'partial');
      const cap = gradle.fetch(c)[0]!;
      assert.equal(spawnSync(cap.argv[0]!, cap.argv.slice(1), { cwd: c.worktree }).status, 0);
      assert.deepEqual(fs.readdirSync(path.join(c.worktree, 'dist')), ['app.js']);
    });

    it('no CLI (npm not bootstrapped first) fails with the remedy; a webDir outside the project fails', () => {
      assert.throws(() => gradle.fetch(capacitor({ cli: false })), /list npm before gradle/);
      assert.throws(() => gradle.fetch(capacitor({ config: '{ "webDir": "../out" }' })), /not inside the project/);
    });

    it('webDir: a .ts literal, and www when absent', () => {
      const c = capacitor();
      fs.rmSync(path.join(c.worktree, 'capacitor.config.json'));
      fs.writeFileSync(path.join(c.worktree, 'capacitor.config.ts'), "const config = { appId: 'x', webDir: 'build/web' };");
      assert.equal(capacitorWebDir(c.worktree), 'build/web');
      fs.writeFileSync(path.join(c.worktree, 'capacitor.config.ts'), "const config = { appId: 'x' };");
      assert.equal(capacitorWebDir(c.worktree), 'www');
    });
  });

  it('the snapshot leaves a read-only modules-2 without locks, and replaces an older one', () => {
    const c = ctx();
    const snap = gradle.fetch(c)[2]!;
    const m2 = path.join(c.cache, 'home', 'caches', 'modules-2');
    fs.mkdirSync(path.join(m2, 'files-2.1', 'g', 'a', '1.0', 'h'), { recursive: true });
    fs.writeFileSync(path.join(m2, 'files-2.1', 'g', 'a', '1.0', 'h', 'a.jar'), 'jar');
    fs.writeFileSync(path.join(m2, 'modules-2.lock'), '');
    fs.writeFileSync(path.join(m2, 'gc.properties'), '');
    const runSnap = () => {
      const r = spawnSync(snap.argv[0]!, snap.argv.slice(1), { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout;
    };
    assert.match(runSnap(), /first snapshot, 1 coordinates/);
    // R5: a version bump and a new dependency show as added and removed coordinates.
    fs.renameSync(path.join(m2, 'files-2.1', 'g', 'a'), path.join(m2, 'files-2.1', 'g', 'b'));
    fs.mkdirSync(path.join(m2, 'files-2.1', 'org.x', 'lib', '2.0'), { recursive: true });
    fs.mkdirSync(path.join(m2, 'files-2.1', 'g', 'a', '1.1'), { recursive: true });
    fs.writeFileSync(path.join(m2, 'files-2.1', 'g', 'a', '1.1', 'a.jar'), 'jar');
    const out = runSnap();
    assert.match(out, /added:\n(  \+ .*\n)*  \+ g:a:1\.1\n/);
    assert.match(out, /  \+ org\.x:lib:2\.0\n/);
    assert.match(out, /removed:\n  - g:a:1\.0\n/);
    const ro = path.join(c.cache, 'ro', 'modules-2');
    assert.equal(fs.readFileSync(path.join(ro, 'files-2.1', 'g', 'a', '1.1', 'a.jar'), 'utf8'), 'jar');
    assert.ok(!fs.existsSync(path.join(ro, 'modules-2.lock')) && !fs.existsSync(path.join(ro, 'gc.properties')));
    assert.equal(fs.statSync(ro).mode & 0o222, 0, 'read-only');
    spawnSync('chmod', ['-R', 'u+w', path.join(c.cache, 'ro')]);   // let tmp cleanup remove it
  });
});

describe('gradle: preflight (R1) and policy (R5)', () => {
  it('a build file changed against the target is a config finding; other changes are not', async () => {
    const root = fs.realpathSync(tmpDir('fleetd-gradle-git-'));
    const { dir } = scaf(path.join(root, 'repo'), { branch: 'main', files: { 'settings.gradle.kts': 'a', 'app/build.gradle.kts': 'a', 'README.md': 'a', [`gradle/wrapper/gradle-wrapper.properties`]: PROPS } });
    sh(dir, ['checkout', '-q', '-b', 'fleet/card/1']);
    commit(dir, { 'app/build.gradle.kts': 'b', 'README.md': 'b' });
    fs.writeFileSync(path.join(dir, 'gradle', 'libs.versions.toml'), 'x');   // untracked: not in git diff
    fs.writeFileSync(path.join(dir, 'settings.gradle.kts'), 'uncommitted');
    const found = await gradle.preflight!(ctx({}, dir));
    assert.deepEqual(found.map((f) => [f.kind, f.package]).sort(), [['config', 'app/build.gradle.kts'], ['config', 'settings.gradle.kts']]);
    sh(dir, ['checkout', '-q', '.']);
    sh(dir, ['checkout', '-q', 'main']);
    assert.deepEqual(await gradle.preflight!(ctx({}, dir)), [], 'the target itself: nothing');
  });

  it('a comparison that fails is a finding, not a pass', async () => {
    const found = await gradle.preflight!(ctx({ target: 'no-such-branch' }));
    assert.equal(found.length, 1);
    assert.equal(found[0]!.kind, 'config');
  });

  it('isBuildFile covers the files that run code in the fetch', () => {
    for (const f of ['build.gradle', 'app/build.gradle.kts', 'android/variables.gradle', 'gradle/libs.versions.toml', 'gradle/wrapper/gradle-wrapper.jar', 'gradlew', 'gradle.properties']) assert.ok(isBuildFile(f), f);
    for (const f of ['README.md', 'app/src/main/Main.kt']) assert.ok(!isBuildFile(f), f);
  });

  it('policy: a repository outside the package hosts is an index finding', async () => {
    const c = ctx();
    fs.writeFileSync(path.join(c.worktree, 'settings.gradle.kts'),
      'dependencyResolutionManagement { repositories { google(); mavenCentral(); maven { url = uri("https://jitpack.io") } } }\n');
    fs.mkdirSync(path.join(c.worktree, 'app'));
    fs.writeFileSync(path.join(c.worktree, 'app', 'build.gradle'), "repositories { maven { url 'https://maven.google.com' } }\n");
    fs.mkdirSync(path.join(c.worktree, 'build'));
    fs.writeFileSync(path.join(c.worktree, 'build', 'x.gradle'), 'maven("https://evil.example")');   // outputs are skipped
    const found = await gradle.policy(c);
    assert.deepEqual(found.map((f) => [f.kind, f.package]), [['index', 'https://jitpack.io']]);
  });

  it('declaredRepos reads the Groovy and Kotlin shapes', () => {
    assert.deepEqual(declaredRepos('maven { url "https://a" }\nmaven { url = uri("https://b") }\nmaven("https://c")\nmaven(url = "https://d")'),
      ['https://a', 'https://b', 'https://c', 'https://d']);
  });
});

describe('gradle: the offline build environment', () => {
  it('gradleRun puts the warmed dist first and gives a scratch home with the keystore copied in', () => {
    const c = ctx();
    const scratch = path.join(path.dirname(c.cache), 'scratch');
    const keystore = path.join(path.dirname(c.cache), 'debug.keystore');
    fs.mkdirSync(path.dirname(keystore), { recursive: true });
    fs.writeFileSync(keystore, 'KEY');
    const o = { cache: c.cache, worktree: c.worktree, merge: c.merge, tools: TOOLS, keystore, scratch };
    assert.throws(() => gradleRun(o), /has not fetched/);
    const bin = path.join(c.cache, 'dist', 'gradle-9.6.1-bin', 'gradle-9.6.1', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'gradle'), '');
    assert.throws(() => gradleRun(o), /has not fetched/, 'no .ok marker: a half-done download');
    fs.writeFileSync(path.join(c.cache, 'dist', 'gradle-9.6.1-bin.ok'), '');
    const g = gradleRun(o);
    assert.equal(g.env.PATH!.split(':')[0], bin);
    assert.equal(g.env.PATH!.split(':')[1], '/usr/lib/jvm/java-21/bin');
    assert.equal(g.env.GRADLE_RO_DEP_CACHE, path.join(c.cache, 'ro'));
    assert.equal(g.env.GRADLE_USER_HOME, path.join(scratch, 'gradle-home'));
    assert.equal(fs.readFileSync(path.join(g.env.ANDROID_USER_HOME!, 'debug.keystore'), 'utf8'), 'KEY');
    assert.deepEqual(g.ro, [c.cache]);
    assert.deepEqual(g.rw, [scratch]);
  });

  it('ensureKeystore makes one 0600 keystore once', { skip: !fs.existsSync(JAVA21) && 'no Java 21' }, () => {
    const dir = fs.realpathSync(tmpDir('fleetd-ks-'));
    const f = ensureKeystore(dir, { java: JAVA21 });
    assert.equal(fs.statSync(f).mode & 0o777, 0o600);
    const before = fs.readFileSync(f);
    assert.deepEqual(fs.readFileSync(ensureKeystore(dir, { java: JAVA21 })), before, 'kept, not remade');
  });
});
