# D-P10 plan: Android app projects

## For humans

What changed: 2026-11-08 10:30 -06:00. A worker's edit to a build file is now noticed as it happens (G422): fleetd pauses the worker, re-syncs the dependencies, and R1's ask comes then, not at the merge. 2026-11-08 09:50 -06:00. A bootstrap ask no longer makes anything wait: the card is held back until you answer, and the rest of the fleet keeps running. 2026-11-08 09:25 -06:00. R5 ruled (option 1, a report only) and built. Bootstrap asks are wired (G423), so R1's ask now reaches your inbox instead of failing the card. The fact-gatherer's prompt has the Gradle line. A live QA job on the local model ran Rounds' unit tests through `"$FLEET_GRADLE"` (208 tests, 0 failures). 2026-11-08 08:45 -06:00. QA's local workers now get the Gradle environment too (ESA at 9bbacde). ESA won't let a job set PATH, so commands name the Gradle binary as `"$FLEET_GRADLE"`; the merge.json drafts below use it everywhere. 2026-11-08 08:10 -06:00. Built (not deployed): the Gradle bootstrap, the offline build environment for land and the pre-judge, the fleet-wide keystore, land building PR projects before the push (R4, your default) and keeping `outputs` as artifacts, and APK downloads. R5 (the dependency report) is not built yet; only the check that refuses repositories outside the package hosts is. A live run through fleetd's own sandbox and egress proxy built Rounds' APK. Still open: QA's Gradle runs (wait on ESA's per-job env), the deploy, and each app's merge.json (drafts below). 2026-11-08 07:00 -06:00. R1, R2 and R3 ruled (defaults; R3 fleet-wide "for now"). The Rounds offline spike passed: debug APK built offline in bwrap in 40 s, NDK and CMake included. R4 and R5 still open. 2026-11-06 23:30 -06:00. First version, after the offline-Gradle spike. Nothing is built yet: it waits on your rulings below.
Human section checked: 2026-11-08 08:10 -06:00

**Read this first**

- **The spike passed.** RoadToHighcrest's debug APK built offline, inside bwrap with no network, from read-only caches. It took 13 s and was signed with a keystore bound read-only (the fingerprints match).
- **Three surprises shape the plan.** The Gradle wrapper (`./gradlew`) can't run from a read-only distribution, so fleet runs the unpacked Gradle directly. AGP ignores `HOME` when looking for the debug keystore and needs `ANDROID_USER_HOME`. Everything Gradle needs is set through environment variables, and ESA jobs can't take per-job environment variables today.
- **One security change compared with npm and the rest.** For those, the online fetch never runs the project's own code. Gradle can't fetch without running the project's build scripts, so the fetch runs repo code, with network limited to the package hosts. Ruling R1.
- **Five rulings needed (R1–R5 below).** I've given a default for each.

### What gets built

1. **A Gradle bootstrap.** Outside the sandbox, with network limited to Google's Maven, Maven Central and the Gradle plugin portal, it fetches the Gradle version the project's wrapper names, unpacks it, and warms a dependency cache. Builds then run offline against both, read-only.
2. **The build environment.** Builds get the SDK in `/opt/android-sdk`, Java 21, a fleet debug keystore, and a writable scratch Gradle home for each job. This applies both to `land`'s build (run by fleetd) and to local workers (run by ESA).
3. **The keystore.** fleet generates one debug keystore once and binds it read-only into every Android build.
4. **The APK out.** After a green build, `land` copies the files `merge.json` names into the task's artifacts. `fleet_download_link` can then hand them to your phone, and the Worker serves `.apk` with Android's MIME type.
5. **Later:** an emulator test runner.

### Your rulings

| # | Question | Default |
|---|---|---|
| R1 | The Gradle fetch runs the project's build scripts with network limited to the package hosts. Accept, or ask you each time a build script changes? | Accept for your own projects; ask when a `*.gradle*` file or `gradle/libs.versions.toml` changes in a fleet branch |
| R2 | Local workers (qa-runner) need environment variables for Gradle. Extend ESA with a per-job `env` (small, in `../external-subagents`), or run Gradle only in `land`? | Extend ESA. QA's `lintDebug` and `testDebugUnitTest` need it |
| R3 | Keystore: one for the whole fleet, or one per project? | One for the whole fleet (the Android norm). Your two apps have different package IDs, so a shared key costs nothing |
| R4 | Rounds lands by PR (GitHub remote, no CI), so no local build makes its APK. Let `land` also run `build` for PR projects when `merge.json` has one? | Yes: `land` runs `build` before pushing, and the APK becomes an artifact |
| R5 | The dependency report for Gradle: coordinates added or changed only, without the publish dates and build-script checks npm gets? | Yes for v1 |

### To make it live (yours)

1. `fleetd/bin/fleet deploy`, then the fleetd restart. No store migration. fleetd makes the keystore on the first Gradle build (`~fleet/.config/fleet/android/debug.keystore`; back it up).
2. Each app's merge.json gets the lines below (merged into what it has), copied into fleet's config dir with `sudo -u fleet`.
   - Rounds: `"ecosystems": ["gradle"]`, `"unit_test": "\"$FLEET_GRADLE\" --offline testDebugUnitTest"`, `"build": "\"$FLEET_GRADLE\" --offline assembleDebug"`, `"outputs": ["app/build/outputs/apk/debug/*.apk"]`, `"gradle": { "tasks": ["assembleDebug", "testDebugUnitTest"] }`.
   - RoadToHighcrest: `"ecosystems": ["npm", "gradle"]`, `"gradle": { "root": "android" }`, `"build": "npm run build && npx cap sync android && cd android && \"$FLEET_GRADLE\" --offline assembleDebug"`, `"outputs": ["android/app/build/outputs/apk/debug/*.apk"]`. Unchecked: whether `cap sync` works with no network.
3. The first task on each app is the real test as `fleet`.
4. Copy the changed prompt by hand (`fleet deploy` does not update the deployed config): `sudo -u fleet sh -c 'cp <checkout>/config.example/prompts/fact-gatherer.md ~fleet/.config/fleet/prompts/'`.
5. A bootstrap ask (R1, or an npm install script) shows in your inbox like a tool ask. Approve it once or for the task; "for this agent type" is refused for bootstrap asks. Until you answer, that card isn't launched (its state reason says which ask), and nothing else waits.
6. When R1's ask fires: when a worker in a card edits a Gradle build file (or any bootstrap input). fleetd pauses the worker, re-syncs, raises the ask, tells the worker the new dependencies aren't installed until you approve, and lets it go on; the card's next launches wait for your answer. If a change reaches the merge unanswered, the merge's re-sync asks too, and that merge is red until you answer. A Gradle re-sync takes about as long as the warm-up (~100 s for Rounds), with the worker's GPU lease kept.

<!-- agents: read the whole file. Humans can stop here. -->

## Agent detail

### Spike, 2026-11-06 23:05–23:20 -06:00 (scratchpad, owner's user, RoadToHighcrest clean clone after `npm ci`, build, `cap sync`)

- Warm run, online: `GRADLE_USER_HOME=<warm> ./gradlew --no-daemon clean assembleDebug` → `caches/modules-2` 228 MB, `wrapper/dists` 489 MB (`gradle-8.14.3-all`).
- RO dependency cache: a copy of `modules-2` with `*.lock` and `gc.properties` removed, `chmod -R a-w` (Gradle's documented preparation), given as `GRADLE_RO_DEP_CACHE` (the dir that *contains* `modules-2`).
- 3a: `./gradlew --offline` with a fresh `GRADLE_USER_HOME` → the wrapper tries to download its distribution (`org.gradle.wrapper.Install.forceFetch`) and fails.
- 3b: the wrapper with `wrapper/` bound read-only → `FileNotFoundException …/gradle-8.14.3-all.zip.lck (Read-only file system)`. The wrapper needs its dists dir writable.
- 3c–3e: run `<dist>/gradle-8.14.3/bin/gradle --no-daemon --offline` directly, dist read-only, in `bwrap --unshare-net` with `--clearenv`-like env (PATH, HOME, ANDROID_HOME, JAVA_HOME, GRADLE_USER_HOME fresh, GRADLE_RO_DEP_CACHE) → dependencies resolve; fails at `:app:validateSigningDebug`, "Unable to create debug keystore in /home/afward/.android". AGP uses `user.home` (passwd), not `$HOME`. With `ANDROID_USER_HOME=<dir>` holding `debug.keystore` bound read-only → `clean assembleDebug` exit 0 in 13 s; `apksigner verify --print-certs` SHA-256 = the keystore's.
- Gotcha met: one non-clean run "passed" without `ANDROID_USER_HOME` because signing was up to date in the project's build dir; always test with `clean`.
- The per-job `GRADLE_USER_HOME` grew to ~290 MB (transforms, build-output caches): per-job scratch, on the job dir or a tmpfs, discarded after. It is rebuilt each job; the cost was within the 13 s above.
### Rounds spike, 2026-11-08 06:56–06:59 -06:00 (`~/.cache/fleet/spike/rounds-2026-11-08/spike.sh`, owner's user, clean clone)

- Gradle 9.6.1-bin run directly; warm online `clean assembleDebug` exit 0. AGP 9.3's default NDK is the installed 28.2 (`ndkVersion` unset, no NDK download), CMake 3.22.1 from `/opt/android-sdk`.
- Offline in bwrap (`--unshare-net`, `--clearenv`, fresh `GRADLE_USER_HOME`, `GRADLE_RO_DEP_CACHE`): exit 0 in 40 s, 54 tasks, all four ABIs' `libcknat.so`; `app-debug.apk` 52 MB, signer SHA-256 = the keystore's.
- AGP 9 writes `debug.keystore.lock` beside the keystore: `ANDROID_USER_HOME` must be a writable per-job dir with only the keystore file bound read-only (as `gradleEnv` already says). A read-only `ANDROID_USER_HOME` fails at `validateSigningDebug`.
- Sizes: per-job `GRADLE_USER_HOME` 817 MB (RoadToHighcrest: 290 MB), RO cache 367 MB, dist 286 MB. Per-job scratch on a tmpfs needs that much RAM; use the job dir.
- Still not run: as the `fleet` user; the bootstrap's egress proxy for the warm step.
- (2026-11-06) Not yet run: Rounds offline (AGP 9.3, Gradle 9.6.1 `-bin`, NDK + CMake for `libcknat.so`); as the `fleet` user; the bootstrap's egress proxy instead of an open network for the warm step.

### Sources read for this plan

- ESA job env is fixed (`../external-subagents/src/job.ts:973`: ESA_*, PI_* only; sandbox `--clearenv` in `src/sandbox.ts:204`); `DelegateSpec` has no env field (`src/types.ts`). R2's extension: `DelegateSpec.env?: Record<string,string>`, merged after ESA's own keys, which it must not override (refuse `ESA_*`, `PI_*`, `PATH`).
- `land` (`fleetd/src/runners/land.ts`): `build` from `merge.json` through `/bin/sh` in the spec worktree on 6a's script line (no network), only when `land: 'build'`; writes `build-ref` and `qa-runs[]` artifacts. `MergeSchema` (`fleetd/src/config/schemas.ts:199`): `ecosystems`, `land: 'pr'|'build'`, `build` (required for `build`). R4 makes `build` optional for `pr` and runs it before the push; a red build stops the push.
- `fleet_download_link` (`fleetd/src/uplink/files.ts`): `{ task, artifact }` read through `readArtifactBytes`, so an APK must be a named artifact of a task the asker may read. New `merge.json` field `outputs: string[]` (repo-relative globs); `land` copies matches after a green build as artifacts named by basename, capped at `FILE_MAX_BYTES` (Rounds' debug APK is 52 MB).
- Worker download headers: `worker/src/files.ts:91`, `application/octet-stream` for everything → `.apk` gets `application/vnd.android.package-archive`.
- Bootstrap contract: `fleetd/src/runners/bootstrap/eco.ts` (`Ecosystem`, `Step`, `CacheLayout`, `EcoName`); orchestration `index.ts` (toolchain check → per ecosystem resolve/fetch on the net line, policy, build on the script line). Drivers are pure and return argv and env.

### The Gradle ecosystem (`gradle.ts`)

- `allow`: `dl.google.com:443`, `maven.google.com:443`, `repo.maven.apache.org:443`, `repo1.maven.org:443`, `plugins.gradle.org:443`, `plugins-artifacts.gradle.org:443`, `services.gradle.org:443`, `downloads.gradle.org:443`, `github.com:443` and `objects.githubusercontent.com:443` only if a distribution redirects there (check in the build's first test against the real proxy). A repo-declared `maven { url }` outside these is a finding of kind `index` (refused), read from `settings.gradle*`/`build.gradle*` by a text scan. shortcut: a text scan misses repositories added from a plugin or an init script; upgrade if a project needs one.
- Distribution: fleetd downloads `distributionUrl` from `gradle/wrapper/gradle-wrapper.properties` itself (a `Download`; check `distributionSha256Sum` when the file has it, and ask when it doesn't, since neither project sets one) and unpacks it to `<paths.pkg>/gradle-dists/<name>/`, shared across projects, read-only to builds. `-all` and `-bin` both work; the build uses `<dist>/bin/gradle`.
- resolve+fetch: one online step, `<dist>/bin/gradle --no-daemon -g <cache>/home <tasks>`, cwd the Gradle root (`android/` for Capacitor, the repo root for Rounds; from `merge.json`, see below). It runs the project's build scripts (R1). Tasks: `merge.json`'s `build` tasks with `--dry-run` do not resolve everything; use the real tasks (`assembleDebug`) once, so AGP's own downloads (aapt2 from Google Maven) land in the cache. Afterwards, copy `home/caches/modules-2` to `<cache>/ro/modules-2` with the documented cleanup.
- Policy findings: R5. `index` from the scan; nothing else in v1. The dependency report lists `group:name:version` added or removed between the last and this `modules-2` (directory listing of `files-2.1/<group>/<name>/<version>`).
- `build` steps: none in the bootstrap itself; the project's build is `land`'s and QA's.
- Toolchains: `java` 21 at `/usr/lib/jvm/java-21-openjdk-amd64` and `/opt/android-sdk` are fleet tools (`Tools.java`, `Tools.androidSdk`); `toolchain.ts` refuses when absent. Java 25 is the default `java` and Gradle 8.14 cannot run on it.
- `merge.json` additions: `gradle: { root: "android" }` (the dir with `settings.gradle*`; default the repo root), `outputs: [...]`.

### The build environment (one function, used by land, the script runner and ESA jobs)

`gradleEnv(project)` → `{ JAVA_HOME, ANDROID_HOME: /opt/android-sdk, ANDROID_USER_HOME: <job>/android-user, GRADLE_USER_HOME: <job>/gradle-home, GRADLE_RO_DEP_CACHE: <cache>/ro, GRADLE_OPTS: -Dorg.gradle.daemon=false }`, plus PATH with `<dist>/bin` first so `gradle` is the fleet's. Binds: the dist and `<cache>/ro` read-only, `/opt/android-sdk` read-only, the keystore read-only at `<job>/android-user/debug.keystore`. The QA command the fact sheet cites is then `gradle --offline …` in the Gradle root, not `./gradlew` (fact-gatherer's prompt needs one line on this for Gradle projects: "cite the wrapper's task list, and run it as `gradle --offline`"; decide wording with the prompt rules from 88ac57d).

### Keystore

`fleet keystore init` (or at fleetd start when absent): `keytool -genkeypair` with the standard debug parameters (alias `androiddebugkey`, store and key password `android`, RSA 2048, 10000 days, `CN=Android Debug,O=Android,C=US`) into `~fleet/.config/fleet/android/debug.keystore`, mode 0600, read by fleetd and bound read-only. Losing it means reinstalling the fleet-built apps, so it goes in the backup list; STEP-5-PLAN item 15 (secure storage) supersedes the file later. R3 per-project: same, under `projects/<key>/debug.keystore`.

### As built, 2026-11-08 (build/step-2)

- `src/runners/bootstrap/gradle.ts`: the driver, `gradleRun`/`gradleSpec` (the build environment), `ensureKeystore`. Departures from the plan above:
  - The distribution is fetched by a fleet-owned step, `fetch-dist` (curl, sha256 check when the properties carry one, unzip, `<cache>/dist/<name>`), not as a `Download`, because `downloads()` runs after the fetch. Only official `services.gradle.org` URLs are accepted. The download redirects to `github.com` and `release-assets.githubusercontent.com` (checked 2026-11-08). Those hosts are that step's own `Step.hosts`; `index.ts`'s net steps now add `s.hosts`. The step that runs the build scripts never gets them, and the repo's wrapper jar never runs.
  - Java ignores `HTTPS_PROXY`, so the warm step sets `JAVA_TOOL_OPTIONS` proxy properties from it.
  - R1's ask is `preflight`: `git diff --name-only refs/heads/<target> -- <root>` in the worktree. Each changed build file is a `config` finding: `*.gradle*`, `libs.versions.toml`, wrapper properties and jar, `gradlew`, `gradle.properties`. A failed comparison is one finding too, never a pass. Until bootstrap asks are wired (G423, `wire.ts` answers every one `denied`), such an ask fails the card's bootstrap instead of asking you.
  - The keystore is copied into a writable per-run Android home under `<tasks>/<task>/gradle-scratch` (removed after), not bound: AGP 9 locks beside it, and the config dir is masked.
- Tools: `java` (`/usr/lib/jvm/java-21-openjdk-amd64/bin/java`) and `androidSdk` (`/opt/android-sdk`) found at fixed places in `daemon/tools.ts`.
- `land.ts`: `#runBuild` (Gradle env when merge.json lists gradle) for both modes; pr builds first when `build` is set; `#outputs` copies `outputs` glob matches (regular files inside the worktree, ≤ `FILE_MAX_BYTES`) to `<tasks>/<task>/outputs/` as `output` artifacts. `test-run.ts` gets the same env for the pre-judge.
- Worker `files.ts`: `contentType()`, `.apk` → `application/vnd.android.package-archive`.
- Tests: `gradle.test.ts` 12, `land.test.ts` +4, Worker +1; fleetd 6104/0 (5 skipped), Worker 34/0.
- Live, 2026-11-08 08:00 (owner's user, `~/.cache/fleet/spike/rounds-2026-11-08/live-src/live.mts`): Rounds' fetch steps through `EgressProxy` + `netLine`, then the offline build through `scriptLine` with `gradleRun`'s env. fetch-dist 2 s, warm 98 s, snapshot, offline `clean assembleDebug` 41 s, APK 52 MB, no egress refusals.
- 08:45: ESA's per-job `env` landed (ESA 9bbacde: `delegate({ env })`, refusing `ESA_*`, `PI_*`, `PATH`, `HOME`); root `package.json` `config.esa_commit` bumped and re-vendored. `buildDelegate` takes `build` (gradleSpec's env without PATH, the cache in `ro_binds`, the scratch in `rw_binds`); `EsaBackend.launch` makes it for a Gradle project, the scratch at `<jobDir>/gradle-scratch`, removed in `#recEnd` (every end path) and with the job dir by cleanup. `gradleRun` adds `FLEET_GRADLE` (the binary) since ESA keeps PATH. fleetd 6105/0.
- 09:25: R5 option 1 (owner): `fetch-snapshot` prints `group:name:version` added and removed against the last snapshot (or the count on the first) into its run report; nothing is judged. G423's asks: `src/runners/bootstrap/asks.ts` (`bootstrapAsks`) over `PolicyGate.raiseAsk` (create + issue in one tx); input_key from the ecosystem and each finding's kind and package; a pending ask is reused, a task-approved one passes, else a new ask; `wait` polls every 2 s; `AskRepo.latest`; the gate refuses a `type` scope on `bootstrap:fetch`. fleetd's own downloads (uv sdists) are still not built. Prompt: fact-gatherer's Gradle line (`config.example` and the stack fixture). fleetd 6109/0.
- 09:50 (advisor review): the scheduler's tick awaits every launch (`loop.ts` `#launchLocal`/`#launchAnthropic`, 5 s ticks), so a bootstrap waiting on a person would stop all launches. Now `bootstrapAsks` never blocks (`wait` ignored, no polling). A pending ask makes `BootstrapResult.pending` (no failRoot), wire's `launchSpec` throws `BootstrapPending`, the scheduler treats it as an outage (requeue, no attempt used), and `#work` skips a ready task whose root has a pending `bootstrap:fetch` ask (`AskRepo.pendingFor`), with that in its state_reason. Asks are keyed on the root, not the report's task: integrate's resync reports under each integrate task. An answer is taken once (approved once, or denied) by the next bootstrap; after that, task-approved asks pass, anything else asks again. fleetd 6112/0.
- Live ESA, 09:20 (`live-src/esa.mts`): Engine on fleetd-like config (masks without `/opt`), profile `qa` (Qwen3.8-27B), qa-runner's prompt and tools, buildDelegate's env and binds: ran `"$FLEET_GRADLE" --offline testDebugUnitTest`, 208 tests, 0 failures, 76 s. It found the task up to date (the worktree's build dir from an earlier build) and re-ran with `--rerun` on its own. Before that, the fetch with tasks `assembleDebug testDebugUnitTest` warmed 459 coordinates and the offline `clean assembleDebug testDebugUnitTest` passed in 42 s.
- Found: the user ESA config (`~/.config/external-subagents/config.json`) masks `/opt/*`, so the SDK is hidden from interactive sessions' ESA jobs; fleetd's ESA config does not mask it. The read-only cache (`<cache>/ro`, `a-w`) needs `chmod -R u+w` before removal: `fleet project remove` (a todo) must do that.
- Not built: the emulator runner.

### Order and tests

1. ESA `env` (R2) in `../external-subagents`, with its tests; bump the vendored copy.
2. `gradle.ts` driver + toolchain entries, pinned by `test/runners/bootstrap/gradle.test.ts` (pure: argv, env, allow, findings from fixture repos for both project shapes).
3. `gradleEnv` + binds in the script runner and `buildDelegate` (`delegate-spec.ts`), tests beside theirs.
4. Keystore init, `merge.json` `gradle` and `outputs`, `land` running `build` for `pr` (R4) and copying outputs; tests in `land.test.ts`.
5. Worker MIME; `files.test.ts`.
6. Live: a gated integration test running the real bootstrap and `land` on a RoadToHighcrest-shaped fixture as the owner's user; then the real projects as `fleet`, after deploy.

### Rejected

- Writable wrapper dists per job (a copy of the 489 MB dist each job): slow, and the wrapper would still try to download if the copy was wrong. Running `bin/gradle` directly is simpler and pins the same version.
- Building the APK in qa-runner and handing it over: a local worker's artifact route is its handoff; a 52 MB binary does not belong there, and `land` already owns "the build".
- Gradle's own offline mirror plugins: extra project config in the owner's repos.
