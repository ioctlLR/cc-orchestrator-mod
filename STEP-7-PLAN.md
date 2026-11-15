# Step 7 plan: the `fleet` user's service, `fleet deploy`, GitHub tokens

Agent-only document (no human section, per `~/.claude/user-memory/project-docs-format.md`). The owner's view of progress is BUILD-STATUS.md.
Created 2026-11-05 09:55 -06:00 by the step 7 planning subagent.

## Orchestrator digest

Scope: BUILD-PLAN step 7 ("The `fleet` user's service, `fleet deploy`, GitHub tokens", after 2, nothing new) and DESIGN §16 step 7: `fleet`'s systemd user unit with linger and its limits, `KillMode` left default; `fleet deploy` installing a release under `~/.local/share/fleet/<version>/` with fleetd, ESA's core at `config.esa_commit`, the pinned mod, pinned `claude` and `pi`, fd and rg; the toolchains in `fleet`'s home bound through `home_binds`; per-account GitHub tokens and the token-expiry issue path for Anthropic and GitHub tokens; `config.example/`; `systemd/fleetd.service`. §16 step 7's last sentence (the client mod's push and fast-forward) is step 4's and built. D-P8 retired issue chats, so linger has one reason left: `fleet` never logs in (DESIGN §2b Service); FLEET-USER's `XDG_RUNTIME_DIR` reason is gone.

**The hard constraint.** The build session cannot run as `fleet` (no sudo; `setpriv` refused). Every sub-item is built and tested as the owner in temp dirs: nothing here touches `/home/fleet`, systemd, the owner's git config or any other system state. What only `fleet` can prove is the owner checklist O7 (§3, end), written as exact commands.

**The decision this plan makes (G531): a release runs JavaScript emitted by `tsc`, not TypeScript through tsx.** Debian's `/usr/bin/node` 22.22.1 has no TypeScript support at all (`process.features.typescript` false; `--experimental-strip-types` throws `ERR_NO_TYPESCRIPT`), and the `#!/usr/bin/env -S node --import tsx` shebangs resolve `tsx` from the cwd, so they fail anywhere outside the repo. `tsc` (TS 7.0.2, already a devDependency) emits `src/` to `dist/` with `.ts` imports rewritten to `.js`, and that tree, laid at the repo's depth beside a `node_modules/`, starts under `cd / && env -i PATH=/usr/bin:/bin /usr/bin/node fleetd/dist/main.js` (measured while planning: usage printed, exit 2, addon loaded). Dev and the tests keep tsx. No runtime dependency is added.

**Sub-items** (T = test-writer, I = implementer; C = Claude subagent, `impl` = local `implement`, `scaf` = local `scaffold`, orch = the orchestrator runs it):

| # | What | T / I |
|---|---|---|
| 7a | release runtime: `fleetd/tsconfig.build.json` → `dist/`; shims `fleetd/bin/{fleetd,fleet}` (and `git-remote-fleet` preferring `dist/`), `/usr/bin/node`, release flags when `RELEASE.json` is beside; `--pi-dir` → ESA `pi.install_dir` | C / C |
| 7b | store: refuse a database newer than this fleetd's `SCHEMA_VERSION` (makes a rollback safe) | C / impl |
| 7c | `fleet deploy stage` (as the owner): export HEAD, `tsc` build, production `node_modules` with the vendored ESA, the addon, the mod, the pins (`claude`, `pi`, fd, rg), `RELEASE.json`, a staging dir group `fleet` | C / C |
| 7d | `fleet deploy install` (as `fleet`): copy into `<home>/.local/share/fleet/<version>/`, load-probe, swap `current`; `fleet deploy` = stage + `sudo -u fleet … install`; integration: a staged release of this repo starts and listens | C / C (int: orch) |
| 7e | `systemd/fleetd.service` and its `systemd-analyze --user verify` test | C / C |
| 7f | GitHub tokens: `fleet github-token set`, `readGithubToken` with `readToken`'s file rules, the expiry and rejection probe with engineer issues, the credential helper against a local smart-HTTP repo | C / C (+ `impl`: the CLI wrapper) |
| 7g | toolchains in `fleet`'s home: tool lookup in `~/.local/bin` and `~/.cargo/bin`, ro binds per tool; `home_binds` refusals for credential places | C / C |
| 7h | `config.example/` completed and loaded through the real loader | `scaf` / C review |

**Dependency graph** (→ = must finish first):
```
7a → 7c → 7d          7g → 7h          7b, 7e, 7f independent
wire.ts: 7a (none), 7f, 7g each one edit: serialize 7f's and 7g's implementations
O7 (owner) after 7d, 7e, 7f; its S5 rows need nothing else
```

**Parallel groups:** S0 (start now): 7a, 7b, 7e, 7f, 7g (tests of all five at once; 7c's and 7d's tests may start too, on §2's interfaces). S1: 7c (after 7a), 7h (after 7g). S2: 7d (after 7c). Critical path: 7a → 7c → 7d → O7.

**Owner checklist O7** (§3, end): fd-find; the first `fleet deploy`; config and secrets into `fleet`'s config dir through the release (`fleet` cannot read the owner's tree); the unit installed and enabled through `systemctl --user -M fleet@`; then the live rows: socket modes and `SO_PEERCRED` with two uids, bubblewrap and the read-only git dir as `fleet`, the limits holding for bubblewrap children and `KillMode`, REMOTE-HELPER S5 under `strace`, `fleet`'s gc after the owner's push, `safe.directory` (now a negative row), the GitHub expiry header, and at the first Anthropic launch the §14 item 4 scan as `fleet`.

**Owner decisions at BUILD-STATUS's top that this step touches** (none resolved here): G148 (O7's gc row checks no `tmp_objdir-incoming-*` is left); G161 (O7's S5 setup runs the first real `fleet project add`, and 7h adds an example `merge.json`); G227 (installing cargo in `fleet`'s home unblocks DESIGN §15's `.cargo/config.toml` precedence check); G385 (every deploy ends in a restart; since 2026-11-15 a `/fleet stop` is kept across it, a pause is not); G428 (every deploy restart drops held asks' rule counts, as any restart does). Not touched: REMOTE-HELPER decision 5, G174, G194, G204. G442 and G469(e) (`--claude-bin`, `--mod-dir`) are this step's own and close with 7a/7d.

Process: BUILD-STATUS "Agent detail", Process, exactly (test-writer → test review → implementer → implementation review → final review → commits by path; 3 tries, then Fable). Vocabulary: DESIGN §0. Gaps: §6, G531–G550. Run fleetd's tests with `PATH=/usr/bin:$PATH`.

## 0. Facts found while planning (load-bearing)

- **The `fleet` user exists and lingers.** `getent passwd fleet` → uid 114, gid 118, home `/home/fleet` (0750 fleet:fleet), shell `/bin/bash`. `loginctl show-user fleet` → `Linger=yes`, `State=lingering` (O7 only confirms it). The owner (uid 1000) is in group `fleet` (118). `/home/fleet/.config` and `.config/fleet` are 0750 (an `accounts/` already exists there), `/home/fleet/.local` is **0700**.
- **Neither user can read the other's tree.** `~afward` is 0750 with no access for `fleet`, so `fleet` cannot read the repo, `../external-subagents`, the owner's `claude` or pi. `~fleet/.local` is 0700, so the owner cannot read or run anything in a release. Hence: `fleet deploy` is two-sided, staged as the owner in a directory both reach and installed as `fleet` (G534); `config.example/` reaches `fleet` inside the release (G547); and the owner's own `fleet` and `git-remote-fleet` cannot be the release's copies, whatever REMOTE-HELPER's "installed beside `fleet` in the release and on the owner's PATH" says (G546).
- **Debian's Node cannot run the source.** `/usr/bin/node` is v22.22.1 built without TypeScript: `node src/main.ts` → `ERR_UNKNOWN_FILE_EXTENSION`; with `--experimental-strip-types` → `ERR_NO_TYPESCRIPT`. `node --import tsx src/cli/fleet.ts` from `/tmp` → `ERR_MODULE_NOT_FOUND: Cannot find package 'tsx' imported from /tmp/`; it works only with the cwd inside the repo. So `fleetd/src/main.ts:1` and `src/cli/fleet.ts:1` (`#!/usr/bin/env -S node --import tsx`), and `fleetd/package.json`'s `bin` entries pointing at `.ts` files, work only from the checkout. `fleetd/bin/git-remote-fleet:6-11` already shows the fix: find tsx's loader by absolute path from the shim's own real location. `tsx` is a devDependency (`fleetd/package.json`).
- **`tsc` emits a runnable tree.** `tsc -p <a tsconfig extending fleetd/tsconfig.json with noEmit false, outDir dist, rootDir src, include src>` emitted `dist/` in 0.3 s with imports rewritten (`from './daemon/args.js'`, `rewriteRelativeImportExtensions`, `fleetd/tsconfig.json`); the one error was `@types/node` not found from a tsconfig outside `fleetd/` (so 7a's `tsconfig.build.json` lives in `fleetd/`, and the build fails on any error). Laid as `<rel>/fleetd/{dist,build,assets,package.json}` beside `<rel>/node_modules`, `cd / && env -i PATH=/usr/bin:/bin /usr/bin/node <rel>/fleetd/dist/main.js --bogus` printed fleetd's usage and exited 2 (every static import, the native addon included, loaded first), and `dist/cli/fleet.js` printed its usage.
- **Paths fleetd finds from its own location** (a release must keep them at the repo's depth, and then no code changes): `FORWARDER` (`src/sandbox/bwrap.ts:21`, `../../assets/forwarder.mjs`), `GIT_HOOKS_DIR` (`src/daemon/wire.ts:121`, `../../assets/git-hooks`), the addon (`src/socket/peer.ts:11`, `../../build/Release/fleet_native.node`), `HANDOFF_JS` (`src/esa/handoff-file.ts:26`, `../../../node_modules/external-subagents/dist/handoff.js`), `HELPER_BIN` (`src/cli/fleet.ts:80`, `../../bin`), `MOD_DIR` (`src/daemon/args.ts:39`, `../../../mod`). `dist/<dir>/x.js` sits at the same depth as `src/<dir>/x.ts`, so all six hold under `<rel>/fleetd/dist/`.
- **The addon is tied to Debian's Node.** It links `libnode.so.127` (SPIKE §8, DESIGN §13), builds offline with `nodedir=/usr` (root `.npmrc`), and must be run by `/usr/bin/node`. The owner's PATH has Node 24 first (`~/.local/bin/node` → `~/.local/lib/nodejs/node-v24.22.1-linux-x64`), which breaks it (BUILD-STATUS Environment). So shims name `/usr/bin/node`, never `node` from PATH.
- **`claude` and pi are relocatable.** `claude` 2.1.318 is one 323 MiB ELF at `~/.local/share/claude/versions/2.1.318` (`~/.local/bin/claude` is a symlink to it); a copy run from an empty environment printed `2.1.318 (Claude Code)`. pi 1.5.0 is the owner's managed install, `~/.pi/agent/install/{current-version,releases/1.5.0/}` (151 MiB, `#!/usr/bin/env node`, `engines.node >=22.19.0`); its `.bin/pi --version` under `env -i PATH=/usr/bin:/bin` printed `1.5.0`, so Debian's Node 22.22.1 runs it. `~/.pi/agent/bin` is empty.
- **fd is not installed; rg is.** No `fd` or `fdfind` on the host's PATH; `/usr/bin/rg` exists. pi's `find` needs fd (DESIGN §13 external-subagents), so the first deploy waits on `sudo apt install fd-find` (O7.0, G549).
- **How ESA finds pi, fd and rg.** `resolvePi` (`node_modules/external-subagents/dist/pi.js:13-33`): `cfg.pi.bin`, else `<pi.install_dir>/current-version` → `releases/<v>/node_modules/.bin/pi`, binding `install_dir` read-only, plus `$XDG_DATA_HOME/pi-node` if present. `hostTool` (`dist/pi.js:40-53`): `<dirname(install_dir)>/bin/<tool>` first, then `fd`/`fdfind`/`rg` on PATH. ESA's default `install_dir` is `~/.pi/agent/install` (`dist/config.js:14`); fleetd's `buildEsaConfig` sets only `pi.extra_extensions: []` (`src/router/esa-config.ts:55`), so as `fleet` it would look in `/home/fleet/.pi/agent/install`, which does not exist. fleetd has no flag for it (`src/daemon/args.ts:41-48`).
- **The sandbox PATH is fleetd's.** ESA sets `PATH: process.env.PATH ?? …` inside every job (`dist/sandbox.js:185`), so pi's `env node` resolves through the unit's `Environment=PATH`. fleetd's own lines use fixed PATHs (`src/anthropic/launch.ts:34` `LINE_PATH = '/usr/bin:/bin'`, `src/runners/run.ts:52`).
- **`--claude-bin` and `--mod-dir` exist** (4k, G442): `src/daemon/args.ts:72-73`, defaults `<home>/.local/bin/claude` and the repo's `mod/`; `wire.ts:387` takes the realpath and runs `checkClaudeVersion` (`src/anthropic/version.ts:45`) under `env {}`; `MEASURED_CLAUDE_VERSION = MIN_CLAUDE_VERSION = '2.1.318'` (`version.ts:13,15`). Both are passed to `ClaudeBackend` and `haikuDeps` (`wire.ts:418,422`). G469(e) asks deploy to pass both.
- **Auto-update is already off on the agent line.** §11a's `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` is, per Claude Code's environment-variable docs as recalled while planning (the page was not opened in this session), equivalent to `DISABLE_AUTOUPDATER` (with the bug command, error reporting and telemetry), and the egress proxy passes only `api.anthropic.com:443` (A-S4 saw no other host). The `--version` probe runs with an empty environment and exits. pi runs with `--offline` (`dist/pi.js:122`) in a network namespace and updates only by `pi update`. Nothing to add (G536).
- **The ESA vendor pin.** Root `package.json` `config.esa_commit` = `78a8056…`; `scripts/vendor-esa.mjs` builds that commit and writes `node_modules/external-subagents/VENDORED.json { commit, dirty: false, at, source_dirty }` (`vendor-esa.mjs:201-205`); today's copy matches the pin. It needs `../external-subagents`, so it runs only on the owner's side.
- **The production tree is listable offline.** `npm ls --omit=dev --parseable --all` at the root lists 30 dirs: fleetd's `zod`, the vendored `external-subagents` and its runtime deps (`@modelcontextprotocol/sdk`, `express`, `hono`, `ajv`, …), plus `node_modules/fleetd`, the workspace link to skip. Root `node_modules` is 72 MiB with dev tools; tsx and esbuild are 0.5 MiB and 12 MiB.
- **systemd and cgroups.** systemd 259. `user@.service:28` `Delegate=pids memory cpu`, and `user@114.service` shows `DelegateControllers=cpu memory pids`, so `MemoryMax`, `CPUQuota` and `TasksMax` take effect in `fleet`'s user unit. `KillMode` unset means `control-group`: every process in the unit's cgroup, bubblewrap children included, dies on stop. `/usr/lib/systemd/system/user@.service.d/10-oomd-user-service-defaults.conf`: `ManagedOOMMemoryPressure=kill`, limit 50%, on every `user@` (systemd-oomd may kill inside `fleet`'s manager under pressure). Host: 32 CPUs, 60 GiB RAM.
- **`systemd-analyze --user verify` exit codes** (measured on a temp unit): an invalid value (`MemoryMax=banana`) only warns, exit 0; a missing `ExecStart` binary exits 1 (`Command … is not executable`); `%h` resolves to the invoking user's home; every run also prints a warning about `/usr/lib/systemd/user/spice-vdagent.service:23`. So a test asserts on stderr lines naming its own unit file, not on the exit code alone.
- **The socket's modes are built.** `src/socket/server.ts:162-196`: socket dir created 0750, bind under a umask holding 0o117, socket chmod 0660; the group is fleetd's primary group (`fleet`). The owner's tools find it through `getent passwd fleet` (`src/cli/socket-client.ts:21-40`). ESA masks `[configDir, ~/logins, socketDir]` in every job (`src/router/esa-config.ts:58`), fleetd's own lines the same (`src/runners/run.ts:509`), so `accounts/*.github` under the config dir is in no sandbox.
- **GitHub, as built in step 2 (6d).** `src/runners/forge.ts`: `readGithubToken` (`:26-38`) trims `accounts/<name>.github` with `O_NOFOLLOW` but checks neither owner nor mode, unlike `readToken` (`src/anthropic/token.ts:80-86`, 0600 or narrower, owned by fleetd's uid); `credentialArgs` (`:64-69`) resets `credential.helper` and sets a shell helper for `https://github.com` that reads the file at each `get`; `gh` (`:88-126`) runs with `GH_TOKEN` in an environment built from nothing and redacts the token. Callers: `land.ts:108`, `merge.ts:210,271`, `external.ts:200`, each reporting only "missing or empty". There is no command that writes the file (`src/cli/fleet.ts:37-41`), no expiry warning and no rejection issue. `git credential fill` is already tested (`test/runners/land.test.ts:40`, `fixture-6d.ts:433`). The fake `gh` (`test/runners/fixture-6d.ts:87-183`) supports only `pr` subcommands and exits 4 on a wrong `GH_TOKEN`.
- **The Anthropic token-expiry path is built** (G440): `checkTokenExpiry` (`src/anthropic/down.ts:170-198`) raises the engineer's `token-expiry:<account>` from mtime + 365 d (`token.ts:14`) within `policy.token_expiry_warn_days` (default 30, `src/config/schemas.ts:142`), at start and every `TOKEN_EXPIRY_CHECK_MS` (`startTokenExpiryChecks`, `wire.ts:423`); a rejected token is G436's `auth` outage with `token-auth:<a>` (G468).
- **The store only migrates up.** `src/store/migrate.ts:31-45` acts only when `user_version < SCHEMA_VERSION` (8); an older fleetd opens a newer database without a word, so a rollback could run old code on a new schema.
- **Bootstrap toolchains.** `src/daemon/tools.ts:12` `TOOL_DIRS = ['/usr/local/bin', '/usr/bin', '/bin']` (G420, "until config names them"); `fleetTools` returns the first match unresolved. `Bootstrapper.#envFor` (`src/runners/bootstrap/index.ts:360-374`) puts each tool's `dirname` on PATH and binds it read-only when it is under home, so a symlinked tool (npm 11's `~/.local/bin/npm` → `../lib/node_modules/npm/bin/npm-cli.js`) would get only its link's directory. DESIGN §4 needs npm ≥ 11.10 (Debian's is 9.2), so the fleet's npm lives in `fleet`'s home.
- **`home_binds` rules today** (`src/config/schemas.ts:65-74`): relative or `~/…`, no `..`, not the whole home. Nothing refuses `~/.ssh`, `~/.config` or a credentials file (FLEET-USER "Hardening worth doing under any option", first bullet). `config.example/agents/implementer.json` binds `~/.cargo/bin`.
- **`config.example/` today**: `accounts/owner.json` (4f), `agents/` (12 types), `prompts/`, `skills/review.md`, `templates/{spec,software,qa}.json`. Missing against DESIGN §12a: `endpoints.json`, `esa-profiles.json` (a profiles object, as `test/fixtures/config/stack/esa-profiles.json`), `loops.json`, `policy.json`, a merge file, `projects/`; G55 left them to step 7. The fixtures `test/fixtures/config/{basic,stack}` have every file kind, `basic` also `accounts/second.json` and `projects/local/afward/scratch{,.merge}.json`. No `systemd/` dir exists.
- **Filesystems.** `/tmp` is tmpfs; `/var/tmp` is btrfs `@` (1777) and `/home/fleet` btrfs `@home`, one filesystem, so `cp --reflink=auto` from a `/var/tmp` staging dir into `fleet`'s home is cheap (SPIKE §11: reflinks work across subvolumes and bind mounts). Host tools for O7: `curl`, `strace`, `systemd-run`, `gh` 2.46.0, git 2.53.0.
- **REMOTE-HELPER changed two of BUILD-PLAN's step-7 verification rows.** "The owner's push into a group-shared bare clone and `fleet`'s gc after it" and "`safe.directory` with a trailing `/*`" were written for path remotes. Under git through fleetd (DESIGN §2b, ruled 2026-10-23) clones are 0700 `fleet`-only, receive-pack runs as `fleet`, and `safe.directory` is not needed (REMOTE-HELPER "What it does to the open G-items", G133, DESIGN §13 "Git through fleetd"). O7 keeps both rows in their new form (G548).

## 1. Layout and seams

```
fleetd/
  tsconfig.build.json            7a: extends tsconfig.json; noEmit false, rootDir src, outDir dist, include src
  bin/fleetd  bin/fleet          7a: shims (new)
  bin/git-remote-fleet           7a: prefers dist/
  src/daemon/args.ts paths.ts    7a: --pi-dir → paths.piInstall
  src/router/esa-config.ts       7a: pi.install_dir from paths.piInstall
  src/store/migrate.ts           7b: refuse user_version > SCHEMA_VERSION
  src/deploy/manifest.ts         7c: RELEASE.json type, the version string, the pins' sources
  src/deploy/stage.ts            7c
  src/deploy/install.ts          7d
  src/cli/fleet.ts               7c/7d: `deploy`, `deploy stage`, `deploy install`; 7f: `github-token set`
  src/cli/token-set.ts           7f: one parameter (the file suffix and the words)
  src/runners/forge.ts           7f: readGithubToken's file rules; credentialArgs' base URL
  src/runners/github-token.ts    7f: the expiry and rejection probe
  src/daemon/tools.ts            7g: fleet's home dirs, a tool's ro binds
  src/runners/bootstrap/index.ts 7g: #envFor takes the binds from tools.ts
  src/config/schemas.ts          7g: home_binds refusals
  src/daemon/wire.ts             7f: start the GitHub probe; 7g: fleetTools(home)
systemd/fleetd.service           7e
config.example/                  7h: endpoints.json esa-profiles.json loops.json policy.json accounts/second.json
                                     projects/local/afward/scratch.json scratch.merge.json
package.json                     7c: config.pi_version "1.5.0" beside config.esa_commit
.gitignore                       7a: fleetd/dist/
```

**A release** (G533) mirrors the repo, so every self-relative path of §0 holds:

```
~/.local/share/fleet/                       (fleet's home)
  current -> <version>                       swapped by rename (G538)
  <version>/                                 e.g. 20261105-c68d760a1b2c (G532)
    RELEASE.json                             §2.2
    bin/fleetd -> ../fleetd/bin/fleetd       shims; readlink -f lands in fleetd/bin
    bin/fleet -> ../fleetd/bin/fleet
    bin/git-remote-fleet -> ../fleetd/bin/git-remote-fleet
    bin/claude                               the pinned ELF (MEASURED_CLAUDE_VERSION)
    fleetd/{dist,assets,bin,build/Release/fleet_native.node,package.json}
    node_modules/                            npm ls --omit=dev, the vendored ESA with VENDORED.json
    mod/                                     the pinned mod, read-only in every agent
    pi/install/{current-version,releases/<v>/}   ESA's managed-install layout
    pi/bin/{fd,rg}                           where ESA's hostTool looks first
    systemd/fleetd.service
    config.example/
```

**The seam between the two users.** `stageRelease` runs as the owner and only reads the owner's tree; `installRelease` runs as `fleet` and only reads the staging dir. `fleet deploy` is `stageRelease` into `/var/tmp/fleet-stage-<12 hex>/ (random; created 0700 by a non-recursive mkdir, then opened to group `fleet`; the version is known only once staged)` (0750, group `fleet`), then `sudo -H -u fleet <stage>/bin/fleet deploy install <stage>`, then removes the staging dir. Tests call `deploy stage --out <tmp>` and `deploy install <tmp> --home <tmp-home>` as one uid; nothing in `fleetd/test` runs `sudo`, `systemctl`, `loginctl` or writes outside its temp dirs.

**The shims** (7a) decide one thing, from the shim's real path (`readlink -f`): `dist/` when `RELEASE.json` is beside its real release dir (a release; G553), else `src/` through tsx's loader found by absolute path (a checkout). When `<fleetd>/../RELEASE.json` exists, `bin/fleetd` puts `--claude-bin <rel>/bin/claude --mod-dir <rel>/mod --pi-dir <rel>/pi/install` before `"$@"` (parseArgs keeps the last value, so a flag given by hand wins). All three run `/usr/bin/node`.

## 2. Interface sketches

A test-writer may rely on these; an implementer may add, not change, without updating this section.

### 2.1 Runtime (7a, 7b)

```ts
// src/daemon/args.ts
export interface Args { /* as now */ piDir?: string }          // --pi-dir <dir>; absent → ESA's default
// src/daemon/paths.ts
export interface PathArgs { /* as now */ piDir?: string }
export interface Paths { /* as now */ piInstall?: string }       // path.resolve(piDir) when given
// src/router/esa-config.ts: step1.pi = { extra_extensions: [], ...(paths.piInstall ? { install_dir: paths.piInstall } : {}) }
// src/store/migrate.ts
export class NewerSchemaError extends Error { readonly found: number; readonly supported: number }
// migrate() throws NewerSchemaError before any write when user_version > SCHEMA_VERSION;
// main.ts prints "the store at <db> is schema <found>; this fleetd supports <supported>: deploy a newer release" and exits 78
// (EX_CONFIG, in the unit's RestartPreventExitStatus, so systemd does not restart it in a loop).
```

### 2.2 Releases (7c, 7d)

```ts
// src/deploy/manifest.ts
export interface ReleaseManifest {
  version: string;            // `${yyyymmdd UTC}-${commit.slice(0, 12)}` (G532)
  commit: string;             // the repo's HEAD, 40 hex
  esa_commit: string;         // VENDORED.json commit, equal to package.json config.esa_commit
  claude: string;             // '2.1.318' as `bin/claude --version` printed it
  pi: string;                 // as `pi --version` printed it, equal to config.pi_version
  fd: string; rg: string;     // versions as printed; recorded, not pinned (G535)
  node: string;               // /usr/bin/node's process.version at stage time
  node_abi: string;           // process.versions.modules, which the addon was built for
  schema_version: number;     // SCHEMA_VERSION of this fleetd (G538)
  staged_at: string;          // ISO
}
export function releaseVersion(commit: string, at: Date): string;

// src/deploy/stage.ts (as the owner)
export interface StageOpts {
  repo: string;               // the checkout (its HEAD is exported)
  out: string;                // the staging dir, created empty; refused if it exists
  claudeFrom: string;         // default ~/.local/share/claude/versions/<MEASURED_CLAUDE_VERSION>
  piFrom: string;             // default ~/.pi/agent/install/releases/<config.pi_version>
  toolDirs?: string[];        // where fd/fdfind and rg are looked up; default ['/usr/bin', '/bin']
  node?: string;              // default '/usr/bin/node'
  group?: string;             // 'fleet' in `fleet deploy`; absent in tests
  allowDirty?: boolean;       // tests only: a dirty tracked tree is otherwise refused
  run?: Runner;               // seam for tsc, node-gyp, npm ls, git archive (default: spawn)
}
export class StageError extends Error { readonly step: string }
export async function stageRelease(o: StageOpts): Promise<{ dir: string; manifest: ReleaseManifest }>;

// src/deploy/install.ts (as fleet)
export interface InstallOpts {
  staged: string;
  home: string;               // fleet's home; tests a temp dir. The prefix is <home>/.local/share/fleet
  activate?: boolean;         // default true: swap current
  run?: Runner;
}
export interface InstallResult {
  version: string; dir: string; activated: boolean; previous?: string;
  unitDiffers: boolean;       // <home>/.config/systemd/user/fleetd.service differs from the release's (or is absent)
  restart: string;            // the command to print: `systemctl --user restart fleetd.service`
}
export async function installRelease(o: InstallOpts): Promise<InstallResult>;
```

CLI (7c, 7d), in `src/cli/fleet.ts`'s style (exit 0 ok, 2 usage, 1 refusal):

```
fleet deploy [--allow-dirty]                      as the owner: stage under /var/tmp (group fleet), then
                                                  sudo -H -u fleet <stage>/bin/fleet deploy install <stage>, then remove the stage
fleet deploy stage --out <dir> [--claude-from <f>] [--pi-from <d>] [--allow-dirty]
fleet deploy install <staged> [--home <dir>] [--no-activate]
```

### 2.3 GitHub (7f)

```ts
// src/cli/token-set.ts: tokenSet(args, kind?: { suffix: '.token' | '.github'; what: string; command: string })
//   `fleet github-token set <account> [--config-dir <dir>]` = tokenSet(args, { suffix: '.github', what: 'GitHub token', command: 'github-token set' })
// src/runners/forge.ts
export function readGithubToken(p: Paths, account: AccountName, o?: { uid?: number }): string | undefined;
//   undefined when missing; throws TokenFileError (token.ts) with issue `github-file:<account>` for a link,
//   a non-regular file, another owner or a mode wider than 0600 (the callers turn it into their refusal text)
export function credentialArgs(p: Paths, account: AccountName, base = 'https://github.com'): string[];
// src/runners/github-token.ts
export interface GithubProbe { account: AccountName; status: 'ok' | 'rejected' | 'unreachable' | 'no-token'; expiresAt?: number }
export async function probeGithubToken(p: Paths, account: AccountName, o?: { gh?: typeof gh }): Promise<GithubProbe>;
//   `gh api --include rate_limit` with GH_TOKEN; HTTP 401 → rejected; a `github-authentication-token-expiration`
//   header → expiresAt; no header → no expiresAt (a token without expiry); a spawn or network failure → unreachable
export function checkGithubTokens(d: TokenExpiryDeps & { probe?: typeof probeGithubToken }): Promise<void>;
//   per account with a .github file: rejected → engineer issue `github-token:<a>`; expiresAt within
//   policy.token_expiry_warn_days → engineer issue `github-token-expiry:<a>`; unreachable → log only
export function startGithubTokenChecks(d: …): { stop(): void };   // at start, then every TOKEN_EXPIRY_CHECK_MS
```

### 2.4 Toolchains (7g)

```ts
// src/daemon/tools.ts
export function toolDirs(home: string): string[];  // [<home>/.local/bin, <home>/.cargo/bin, /usr/local/bin, /usr/bin, /bin]
export function fleetTools(home: string, dirs?: string[]): Tools;          // first match per tool, as now
export function toolBinds(home: string, tools: Tools): { path: string; rw: false }[];
//   per tool whose realpath is under home: the dir of the found path, and
//   npm → the package root of its realpath (…/lib/node_modules/npm); uv → <home>/.local/share/uv/python if it exists;
//   cargo → <home>/.rustup if it exists. Never <home>/.cargo itself.
// src/config/schemas.ts: homeBindPath additionally refuses G544's places, with the reason naming the place
```

### 2.5 The unit (7e)

```ini
[Unit]
Description=fleetd, the fleet daemon (DESIGN §2b Service)

[Service]
Type=simple
ExecStart=%h/.local/share/fleet/current/bin/fleetd
Environment=PATH=/usr/bin:/bin
UMask=0027
MemoryMax=24G
CPUQuota=1600%
TasksMax=4096
Restart=on-failure
RestartSec=10s
RestartPreventExitStatus=2 75 78
TimeoutStopSec=90s

[Install]
WantedBy=default.target
```

No `KillMode=` line (DESIGN §16 step 7: left default, so every agent dies with fleetd). Values per G539.

## 3. Sub-items

No sub-item needs the owner, the GPU or a token (fakes only; the live token and GitHub rows are O7's). Rules for every sub-item: temp dirs only (`test/helpers/tmp.ts`); no `sudo`, `systemctl` (other than `systemd-analyze --user verify` on a temp file), `loginctl` or network; no write under the real `~/.config`, `~/.cache`, `/home/fleet` or `/var/tmp` (7c's default staging root is a parameter the tests set). A token appears in no argv, log line, error, fixture or file outside its own token file; tests use `ghp-FAKE-test-token` and `sk-ant-oat01-FAKE-test-token` and assert their absence. Run with `PATH=/usr/bin:$PATH`.

**7a. Release runtime.** Files: `fleetd/tsconfig.build.json`, `fleetd/bin/fleetd`, `fleetd/bin/fleet` (new shims), `fleetd/bin/git-remote-fleet`, `src/daemon/args.ts`, `src/daemon/paths.ts`, `src/router/esa-config.ts`, `fleetd/package.json` (`"build": "tsc -p tsconfig.build.json"`; `bin` entries → the shims), `.gitignore`. Tests: `test/daemon/args.test.ts`, `test/daemon/paths.test.ts`, `test/router/esa-config.test.ts` (extended), `test/integration/release-runtime.int.test.ts`. Depends on nothing. Owner/GPU/token: none.
- `--pi-dir <dir>` parsed like `--mod-dir`; `paths().piInstall` resolved; `buildEsaConfig` sets `pi.install_dir` to it and keeps `extra_extensions: []`; absent, ESA's default stands and nothing else changes [§0 ESA pi; G537].
- `tsc -p tsconfig.build.json` exits 0 and writes only under `fleetd/dist/`; `npm run check` is unchanged (still `noEmit`).
- integration: build into a temp `outDir`, lay `<tmp>/rel/fleetd/{dist,assets,bin,build,package.json}` with `<tmp>/rel/node_modules` → the repo's and a `RELEASE.json`; from `cwd: /` with `env: { PATH: '/usr/bin:/bin' }`: `rel/bin/fleetd --bogus` (a symlink, as in a release) exits 2 with fleetd's usage (proves dist, the addon and the release flags parse: the usage names `--pi-dir`); `rel/bin/fleet` exits 2 with `fleet: no command`; a fake `fleetd` started through the shim receives `--claude-bin <rel>/bin/claude --mod-dir <rel>/mod --pi-dir <rel>/pi/install` before the caller's arguments (assert by `--state-dir` of a temp dir plus `--dev` and reading the "listening" log's paths, or by a stub `dist/main.js` that prints its argv); without `RELEASE.json` no release flags are added; in the checkout (no `dist/`) the shims run `src/` through tsx from `cwd: /` [§0 Debian's Node; G531].
- `git-remote-fleet` runs `dist/cli/git-remote-fleet.js` in a release (`RELEASE.json` beside its real release dir, G553), else today's tsx path; both with `/usr/bin/node`.

**7b. Store downgrade guard.** Files: `src/store/migrate.ts`, `src/main.ts` (the message). Tests: `test/store/schema.test.ts` (extended). Depends on nothing. `impl` from the failing tests.
- a database with `user_version` = `SCHEMA_VERSION + 1` makes `migrate` throw `NewerSchemaError { found, supported }` and leaves the file byte-identical (no WAL switch either: check before any `exec`); equal and lower versions behave as now; `main.ts` exits 78 with the message of §2.1 [§0 store; G538, G539].

**7c. `fleet deploy stage`.** Files: `src/deploy/{manifest,stage}.ts`, `src/cli/fleet.ts` (the `deploy` dispatch and usage), root `package.json` (`config.pi_version`). Tests: `test/deploy/manifest.test.ts`, `test/deploy/stage.test.ts`. Depends on 7a. Claude (it decides what leaves the owner's tree).
- refusals before anything is written: a dirty tracked tree (`git status --porcelain --untracked-files=no` non-empty) without `allowDirty`; `node_modules/external-subagents/VENDORED.json` missing, `dirty: true`, or `commit` ≠ `config.esa_commit`; `claudeFrom` missing, or its `--version` (run under `env {}`) ≠ `MEASURED_CLAUDE_VERSION`; `piFrom/node_modules/.bin/pi --version` (under `PATH=/usr/bin:/bin`) ≠ `config.pi_version`; no `fd`/`fdfind` or no `rg` in `toolDirs` (the message says `sudo apt install fd-find`, G549); `out` exists. Each refusal is a `StageError` naming its step [G535].
- tools by path, never from PATH (the owner's PATH has Node 24 first): `<repo>/node_modules/.bin/tsc`, `/usr/bin/node-gyp`, `/usr/bin/node` for `npm ls` (`/usr/bin/npm`), `/usr/bin/git`; a unit row with a poisoned PATH proves it.
- steps (each through `run`, so the unit tests use a fake runner and fixture trees): `git archive HEAD` of `fleetd/{src,assets,bin,native,binding.gyp,package.json,tsconfig.json,tsconfig.build.json}`, `mod`, `config.example`, `systemd`, `package.json`, `.npmrc` into `<out>/.export`; `tsc -p fleetd/tsconfig.build.json` there with `node_modules` linked to the repo's (as `vendor-esa.mjs` step 3 does), output `<out>/fleetd/dist`; `node-gyp rebuild --nodedir=/usr` offline in the export, then the `.node` into `<out>/fleetd/build/Release/`; the dirs `npm ls --omit=dev --parseable --all` lists, less the root and `node_modules/fleetd`, copied to `<out>/node_modules/` with their relative paths; `claude` → `<out>/bin/claude` (0755); pi's release → `<out>/pi/install/releases/<v>/` and `current-version`; fd (as `fd`) and rg → `<out>/pi/bin/`; the three `bin/` symlinks; `RELEASE.json`; `.export` removed. Copies use `cp --reflink=auto` semantics (`fs.cpSync` with `mode: COPYFILE_FICLONE`).
- with `group`, the staging dir and everything in it is chgrp'd to it, dirs 0750, files 0640 or 0750 when executable; without it, the same modes [G534].
- the staged tree holds no secret: a scan of every file for the fake tokens and for any path under the repo's or the owner's config dir finds none; no `.git`, `test/`, docs or `node_modules/.bin` dev tools are staged.
- `claude plugin validate <out>/mod` with the staged `bin/claude` under `env { HOME: <tmp>, CLAUDE_CONFIG_DIR: <tmp>/cc, PATH: '/usr/bin:/bin' }` passes, as CLAUDE.md asks before anything launches (a fake `claude` in unit tests records the call) [CLAUDE.md Working rules].
- manifest: every §2.2 field; `releaseVersion('c68d760a1b2c…', 2026-11-05)` = `20261105-c68d760a1b2c`.

**7d. `fleet deploy install` and the end-to-end stage.** Files: `src/deploy/install.ts`, `src/cli/fleet.ts` (`deploy install`, and `deploy` = stage + `sudo -u fleet` + cleanup). Tests: `test/deploy/install.test.ts`, `test/integration/deploy.int.test.ts`. Depends on 7c. Claude; the orchestrator runs the integration file.
- install into `<home>/.local/share/fleet/`: dirs created 0750 (`~/.local` keeps its own mode if it exists); copy to `<prefix>/.<version>.tmp-XXXXXX` then rename to `<prefix>/<version>`; a `<version>` already present with an equal `RELEASE.json` is reused (re-activation), a different one refused; the probe before activation: `bin/claude --version` equals the manifest, `pi --version` equals it, `bin/fleetd --bogus` exits 2 with fleetd's usage (every module, the addon included, loads); a probe failure leaves `current` untouched and removes the new dir [G538].
- activation: a new symlink `<prefix>/.current.tmp` → `<version>` renamed over `current`; `previous` reported; `--no-activate` stops before it.
- `unitDiffers` compares `<release>/systemd/fleetd.service` with `<home>/.config/systemd/user/fleetd.service`; install never writes the unit and never runs `systemctl`: it prints the commands (O7.4's) [G539].
- `fleet deploy` (as the owner) builds the `sudo -u fleet` argv exactly: `['sudo', '-H', '-u', 'fleet', '--', '<stage>/bin/fleet', 'deploy', 'install', '<stage>']` (`-H`: the install's home is `os.homedir()`, so HOME must be `fleet`'s) (a unit test with a fake `sudo` on PATH records it), removes the staging dir on success and on failure, then restarts fleetd (`sudo -- /usr/bin/systemctl --user -M fleet@ restart fleetd.service`; owner, 2026-11-09, after a skipped restart left pipeline 16 on the old release) and prints the version; a failed restart is refused with the command to run.
- integration (orchestrator; `PATH=/usr/bin:$PATH`): stage this repo's HEAD with `allowDirty`, fake `claude` and pi trees (scripts printing the pinned versions; the real 323 MiB ELF only with `FLEET_DEPLOY_REAL_CLAUDE=1`), `toolDirs` with a fake `fd`, into a temp out; install into a temp home; then `<home>/.local/share/fleet/current/bin/fleetd --state-dir <tmp> --config-dir <copy of test/fixtures/config/basic, its endpoints.json `base_url` rewritten to a dead loopback port, so nothing reaches llama-router or the GPU> --dev` from `cwd: /` under `env -i PATH=/usr/bin:/bin HOME=<tmp-home>` logs "listening" within 15 s with the router down and exits 0 on SIGTERM; its log shows `claudeBin` under the release; the state dir holds no fake token.

**7e. The unit file.** Files: `systemd/fleetd.service` (§2.5). Tests: `test/deploy/unit.test.ts`. Depends on nothing. Claude.
- the file parses as INI with exactly the keys of §2.5 and no `KillMode`; `ExecStart` is `%h/.local/share/fleet/current/bin/fleetd` with no arguments (the shim adds the release flags, 7a) [DESIGN §16 step 7; §2b Service].
- verify: a copy with `%h/.local/share/fleet/current` replaced by a temp release holding an executable stub `bin/fleetd`; `systemd-analyze --user verify <copy>` exits 0 and prints no stderr line naming the copy (unrelated units' warnings are ignored); a mutant with `MemoryMax=banana` does print one (the test proves its own filter); a mutant pointing `ExecStart` at a missing file exits non-zero. Skipped with the reason when `systemd-analyze` is absent [§0 systemd-analyze].

**7f. GitHub tokens.** Files: `src/cli/token-set.ts`, `src/cli/fleet.ts` (`github-token set`), `src/runners/forge.ts`, `src/runners/github-token.ts`, `src/runners/{land,merge,external}.ts` (the refusal text for a refused file), `src/daemon/wire.ts` (start and stop the probe beside `startTokenExpiryChecks`), `test/runners/fixture-6d.ts` (the fake `gh` answers `api --include rate_limit`). Tests: `test/cli/github-token-set.test.ts`, `test/runners/forge-token.test.ts`, `test/runners/github-token.test.ts`, `test/daemon/wiring-tokens.test.ts`, `test/integration/credential-http.int.test.ts`. Depends on nothing (its `wire.ts` edit serialized with 7g's). Claude; `impl` may write the CLI wrapper from its failing tests.
- `fleet github-token set <account>`: `token-set.ts`'s rules unchanged but the file `accounts/<account>.github` and the words "GitHub token"; `token set` byte-identical in behaviour (its tests unchanged) [DESIGN §2b GitHub, §12; G540].
- `readGithubToken`: a symlink, a non-regular file, another owner or a mode wider than 0600 → `TokenFileError` with issue `github-file:<account>`; land, merge and the CI poll name that reason instead of "missing or empty"; a good file reads as today.
- `credentialArgs(p, a, base)`: `base` defaults to `https://github.com`, so every existing argv is unchanged; integration: a Node HTTP server running `git http-backend` (`GIT_PROJECT_ROOT` a temp dir, `http.receivepack true`) that answers 401 with `WWW-Authenticate: Basic` unless the request carries `x-access-token:<token>`; `git push` and `git fetch` with fleetd's git env (`gitEnv`, `GIT_TERMINAL_PROMPT=0`) and `credentialArgs(p, a, 'http://127.0.0.1:<port>')` succeed; with a wrong token file they fail with git's authentication error and no prompt; after `fleet github-token set` replaces the file, the next push uses the new token (read at each `get`); `GIT_TRACE` output and the server's request log show the file path, never the token [§0 GitHub; DESIGN §2b "a credential helper fleetd sets per command"; G542].
- probe: the fake `gh` answers `api --include rate_limit` with a status line, headers and `{}`; rows: header `github-authentication-token-expiration: 2026-12-01 00:00:00 UTC` → `expiresAt` that instant; no header → none; HTTP 401 (`Bad credentials`) → `rejected`; gh missing or killed → `unreachable`; the probe's argv holds no token (the fake records argv and env; `GH_TOKEN` only in env) [G541].
- issues, on a fake clock (`test/helpers/clock.ts`): at start, an account whose GitHub token expires within `token_expiry_warn_days` gets the engineer's `github-token-expiry:<a>` and a rejected one `github-token:<a>`; one day later each is raised again (an event on the same issue, as `token-expiry`); no issue for an unreachable probe or an account with no `.github` file; and in the same world the Anthropic token with an mtime 340 days old raises `token-expiry:<a>`, so both kinds of the expiry path are pinned together [DESIGN §2b "a renewal coming due raising an issue, as for the Anthropic tokens"; G440].
- masks: an ESA job's and a script run's line built for a config dir holding `accounts/owner.github` shows that dir in its masks (a unit row on `buildEsaConfig` and `ScriptRunner`'s LineSpec; no bwrap needed) [DESIGN §2b "neither reaches a sandbox"].

**7g. Toolchains in `fleet`'s home.** Files: `src/daemon/tools.ts`, `src/runners/bootstrap/index.ts` (`#envFor` uses `toolBinds`), `src/config/schemas.ts` (`homeBindPath`), `src/daemon/wire.ts` (`fleetTools(os.homedir())`), `config.example/agents/*.json` only if a refusal hits one. Tests: `test/daemon/tools.test.ts`, `test/config/hardening.test.ts` (extended), `test/runners/bootstrap/env.test.ts` (or the existing bootstrap test file that pins `#envFor`). Depends on nothing (its `wire.ts` edit serialized with 7f's). Claude.
- lookup on a temp home with fake trees: `<home>/.local/bin/npm` (a symlink into `<home>/.local/lib/node_modules/npm/bin/npm-cli.js`) beats `/usr/bin/npm`; `<home>/.cargo/bin/cargo` is found; `uv` in `<home>/.local/bin`; nothing in home → today's `/usr/local/bin`, `/usr/bin`, `/bin` answers unchanged [DESIGN §2b Deploy "Toolchains … installed in `fleet`'s home"; §4 Bootstrap npm ≥ 11.10; G543].
- binds: npm → `<home>/.local/bin` and `<home>/.local/lib/node_modules/npm` read-only; uv → `<home>/.local/bin` and, if present, `<home>/.local/share/uv/python`; cargo → `<home>/.cargo/bin` and, if present, `<home>/.rustup`; never `<home>/.cargo`, `<home>/.local` or `<home>` itself; a tool outside home binds nothing [G543].
- `home_binds` refusals at load, each naming the place: G544's list, its descendants and its ancestors; `~/.cargo/bin` and `~/.rustup` load; every `config.example/agents/*.json` and every fixture still loads [FLEET-USER "Hardening", first bullet; G544].

**7h. `config.example/` completed.** Files: `config.example/{endpoints,esa-profiles,loops,policy}.json`, `config.example/accounts/second.json`, `config.example/projects/local/afward/scratch.json`, `scratch.merge.json`. Tests: `test/config/example.test.ts`. Depends on 7g (the refusals). `scaf` writes the JSON from `test/fixtures/config/{basic,stack}` and DESIGN §12's defaults; Claude reviews.
- the real loader (`src/config/load.ts`) loads `config.example/` with no error and no warning, a `UserResolver` stub mapping `afward` → 1000 and fleetd's uid 114; every prompt, skill, template and profile reference resolves; `policy.json` states DESIGN §12's defaults explicitly (`max_attempts` 2, `rounds` 3/3/2, `active_ms` 45 min, `swap_quantum` 10 min, `yield_min_hold` 120 s, the wait classes' 5 and 30 min, `citation_header_words` 40, `token_expiry_warn_days` 30); `accounts/second.json` has `names`, `wait_class: "urgent"`, no `unix_user`, no `engineer`; `endpoints.json` names llama-router at `http://localhost:11434` with the §12 characterization models; no file holds a secret (the loader never reads `*.token`, `*.github` or `router.key`, and none is in the dir) [DESIGN §12, §12a; G545].

### Owner checklist O7 (the owner runs these; the build cannot)

Run in order, from the repo (`cd ~/src/cc-orchestrator-mod`). `~fleet` is `/home/fleet`. Each row says what passing looks like; record results in SPIKE.md (a new section "§15. As the `fleet` user") and DESIGN §13, and tick BUILD-PLAN step 0's row "The owner's push … the unit's limits …" and §15 To verify "The `fleet` user".

**O7.0 Prerequisites (once).**
```
loginctl show-user fleet -p Linger                      # Linger=yes (it already is; else: sudo loginctl enable-linger fleet)
id -nG                                                  # includes fleet
sudo apt install fd-find                                # fd is not installed; deploy refuses without it
command -v fdfind rg bwrap gh git curl strace           # all found under /usr/bin
ln -sf ~/src/cc-orchestrator-mod/fleetd/bin/fleet ~/.local/bin/fleet               # the owner's CLI (G546)
ln -sf ~/src/cc-orchestrator-mod/fleetd/bin/git-remote-fleet ~/.local/bin/git-remote-fleet
```

**O7.1 Re-check the sandbox as `fleet`** (SPIKE §5).
```
sudo -u fleet bwrap --ro-bind / / --dev /dev --proc /proc --unshare-all --die-with-parent true && echo BWRAP-OK
sudo -u fleet -H bash -c 'set -e; d=$(mktemp -d); git init -q "$d/r"; git -C "$d/r" -c user.name=x -c user.email=x@x commit -q --allow-empty -m x
  bwrap --ro-bind / / --dev /dev --proc /proc --unshare-all --die-with-parent git -C "$d/r" status --short && echo STATUS-OK
  bwrap --ro-bind / / --dev /dev --proc /proc --unshare-all --die-with-parent git -C "$d/r" update-ref refs/heads/y HEAD || echo UPDATE-REF-REFUSED
  rm -rf "$d"'
sudo -u fleet -H sh -c 'd=~/.cache/fleet-reflink-probe; mkdir -p $d && head -c 1M /dev/urandom > $d/a && cp --reflink=always $d/a $d/b && echo REFLINK-OK; rm -r $d'
```
Pass: `BWRAP-OK`, `STATUS-OK`, `UPDATE-REF-REFUSED` (with `Read-only file system`), `REFLINK-OK`.

**O7.2 The first deploy.**
```
git status --porcelain --untracked-files=no            # empty
PATH=/usr/bin:$PATH npm install                         # vendors ESA at the pin, builds the addon
PATH=/usr/bin:$PATH fleet deploy                        # stages under /var/tmp, asks for sudo, installs as fleet; prints <version>
sudo -u fleet readlink ~fleet/.local/share/fleet/current                    # <version>
sudo -u fleet ~fleet/.local/share/fleet/current/bin/claude --version        # 2.1.318 (Claude Code)
sudo -u fleet env -i PATH=/usr/bin:/bin ~fleet/.local/share/fleet/current/pi/install/releases/1.5.0/node_modules/.bin/pi --version   # 1.5.0
sudo -u fleet ~fleet/.local/share/fleet/current/pi/bin/fd --version; sudo -u fleet ~fleet/.local/share/fleet/current/pi/bin/rg --version
ls -d /var/tmp/fleet-stage-* 2>/dev/null                # nothing left
```

**O7.3 Config and secrets into `fleet`'s config dir** (through the release, since `fleet` cannot read the repo; G547).
```
sudo -u fleet cp -rn ~fleet/.local/share/fleet/current/config.example/. ~fleet/.config/fleet/
sudoedit ~fleet/.config/fleet/accounts/second.json      # names; and remove projects/local/afward/scratch* unless step 8 uses them
jq .profiles ~/.config/external-subagents/config.json | sudo -u fleet tee ~fleet/.config/fleet/esa-profiles.json >/dev/null
sudo -H -u fleet ~fleet/.local/share/fleet/current/bin/fleet router-key set < ~/.config/fleet/router.key
sudo -H -u fleet ~fleet/.local/share/fleet/current/bin/fleet token set owner < ~/.config/fleet/accounts/owner.token
sudo -H -u fleet ~fleet/.local/share/fleet/current/bin/fleet github-token set owner        # paste the fine-grained token at the prompt
sudo -H -u fleet ~fleet/.local/share/fleet/current/bin/fleet github-token set owner --owner NVorbis   # the NVorbis org's token (2026-11-05: one token per GitHub owner; needs a release built at cc2945e or later)
sudo -u fleet ls -l ~fleet/.config/fleet/router.key ~fleet/.config/fleet/accounts/      # every secret -rw------- fleet
```
The GitHub token: fine-grained, the owner's repos only, Contents and Pull requests read-write, no Workflows (DESIGN §2b).

**O7.4 The unit.**
```
sudo -u fleet install -D -m 0644 ~fleet/.local/share/fleet/current/systemd/fleetd.service ~fleet/.config/systemd/user/fleetd.service
sudo -H -u fleet env XDG_RUNTIME_DIR=/run/user/$(id -u fleet) systemd-analyze --user verify ~fleet/.config/systemd/user/fleetd.service; echo "exit $?"   # exit 0, and no line naming fleetd.service or 'Failed' (G557: sudo drops XDG_RUNTIME_DIR, and verify then fails with 'Failed to initialize manager', which a grep for the unit alone would miss)
sudo systemctl --user -M fleet@ daemon-reload
sudo systemctl --user -M fleet@ enable --now fleetd.service
sudo systemctl --user -M fleet@ is-active fleetd.service                                # active
sudo journalctl _UID=114 _SYSTEMD_USER_UNIT=fleetd.service -n 30 --no-pager            # "listening"; no "re-check DESIGN §13"; no claude-version refusal
```
Then set the owner's fleet mod's `socket` option to `/home/fleet/run/fleetd.sock` (and keep the dev fleetd on its own `--state-dir` socket).
The owner's mod, client role, done 2026-11-05 19:55 -06:00. It loads from the checkout, since the owner cannot read `~fleet/.local`. The repo's `.claude-plugin/marketplace.json` is the marketplace `fleet-local`. The helper dir holds only a symlink to the checkout's `git-remote-fleet`:
```
mkdir -p ~/.local/share/fleet-client/bin && ln -sfn ~/src/cc-orchestrator-mod/fleetd/bin/git-remote-fleet ~/.local/share/fleet-client/bin/git-remote-fleet
claude plugin marketplace add ~/src/cc-orchestrator-mod
claude plugin install fleet@fleet-local --config role=client --config socket=/home/fleet/run/fleetd.sock --config helper=$HOME/.local/share/fleet-client/bin
```
Checked with a Haiku `claude -p`: `POST /v1/attach` returned 200 over the production socket, and `detach` returned 200 at exit. A local-directory marketplace loads the mod live from the checkout, so a change there reaches the owner's chats at their next start.

**O7.5 Sockets and `SO_PEERCRED` as two uids** (SPIKE §8; DESIGN §2b Service).
```
stat -c '%a %U %G' ~fleet/run ~fleet/run/fleetd.sock    # 750 fleet fleet / 660 fleet fleet
curl -sS --unix-socket ~fleet/run/fleetd.sock -X POST -H 'content-type: application/json' -d '{}' http://fleetd/v1/grants
                                                        # owner: not a 403; expect 410 "reattach" (the peer passed; no attachment)
sudo -u fleet curl -sS --unix-socket /home/fleet/run/fleetd.sock -X POST -H 'content-type: application/json' -d '{}' http://fleetd/v1/grants
                                                        # fleet: 403, "code":"forbidden_peer", "reason":"fleet-uid" (the peer check, server.ts:297, runs before the body schema, :325)
```

**O7.6 The limits hold for bubblewrap children, and `KillMode`** (BUILD-PLAN step 0 row; §15 To verify).
```
sudo systemctl --user -M fleet@ show fleetd.service -p MemoryMax -p CPUQuotaPerSecUSec -p TasksMax -p KillMode
                                                        # 25769803776, 16s, 4096, control-group
sudo systemd-run --user -M fleet@ --wait --pipe -p MemoryMax=256M -p MemorySwapMax=0 \
  /usr/bin/bwrap --ro-bind / / --dev /dev --proc /proc --unshare-all --die-with-parent \
  /usr/bin/python3 -c 'b = bytearray(512 << 20); print("NOT KILLED")'
                                                        # no NOT KILLED; systemd-run reports result 'oom-kill'
sudo systemd-run --user -M fleet@ --wait --pipe -p TasksMax=32 \
  /usr/bin/bwrap --ro-bind / / --dev /dev --proc /proc --unshare-all --die-with-parent \
  /bin/sh -c 'for i in $(seq 64); do sleep 3 & done; wait'
                                                        # "Cannot fork" / "Resource temporarily unavailable"
sudo systemd-run --user -M fleet@ --wait --pipe -p CPUQuota=100% \
  /usr/bin/bwrap --ro-bind / / --dev /dev --proc /proc --unshare-all --die-with-parent \
  /bin/sh -c 'for i in 1 2 3 4; do timeout 5 sh -c "while :; do :; done" & done; wait'
                                                        # "CPU time consumed" about 5 s, not 20 s
```
At the first local job (step 8, or a test task): `for p in $(pgrep -u fleet -x bwrap); do cat /proc/$p/cgroup; done` → every line ends `app.slice/fleetd.service`; then `sudo systemctl --user -M fleet@ restart fleetd.service` and `pgrep -u fleet -x bwrap` right after the stop → none left behind (the job is replaced from its handoff after the start, §11a).

**O7.7 REMOTE-HELPER S5, gc as `fleet`, and `safe.directory`** (REMOTE-HELPER spike plan S5; BUILD-PLAN step 0 row; G148, G161, G548).
```
git init -q ~/src/fleet-s5 && git -C ~/src/fleet-s5 commit -q --allow-empty -m init
fleet project add ~/src/fleet-s5 --account owner        # project local/afward/fleet-s5: remote fleet = fleet::local/afward/fleet-s5, … pushed
cd ~/src/fleet-s5 && git commit -q --allow-empty -m s5
strace -f -qq -e trace=%file -o /tmp/s5-push.trace git push fleet HEAD:refs/heads/s5
strace -f -qq -e trace=%file -o /tmp/s5-fetch.trace git fetch fleet
grep -c /home/fleet/projects /tmp/s5-push.trace /tmp/s5-fetch.trace                    # 0 and 0
sudo stat -c '%a %U' /home/fleet/projects/local/afward/fleet-s5                        # 700 fleet
git ls-remote /home/fleet/projects/local/afward/fleet-s5; echo rc=$?                   # fails: the helper is the only route
sudo -u fleet git -C /home/fleet/projects/local/afward/fleet-s5 gc --prune=now && echo GC-OK
sudo find /home/fleet/projects/local/afward/fleet-s5 ! -user fleet | head               # nothing
sudo -u fleet sh -c 'ls -d /home/fleet/projects/local/afward/fleet-s5/objects/tmp_objdir-incoming-* 2>/dev/null' # nothing (G148)
git config --global --get-all safe.directory | grep -c /home/fleet                      # 0: no waiver is needed or set
git push fleet --force HEAD~1:refs/heads/s5; echo rc=$?                                 # refused (no force-push, §2b)
```
Remove afterwards: `rm -rf ~/src/fleet-s5 /tmp/s5-*.trace`; the project's clone stays in `fleet`'s projects until a project-remove exists (none is designed; leave it).

**O7.8 GitHub, live.**
```
sudo -H -u fleet sh -c 'GH_TOKEN=$(cat ~/.config/fleet/accounts/owner.github) GH_CONFIG_DIR=$(mktemp -d) gh api --include rate_limit' \
  | grep -i '^github-authentication-token-expiration'   # one header with the date chosen at creation (G541's premise)
sudo journalctl _UID=114 _SYSTEMD_USER_UNIT=fleetd.service --no-pager | grep -i github  # no probe failure
sudo -H -u fleet sh -c 'grep -rlF -- "$(cat ~/.config/fleet/accounts/owner.github)" ~/.cache/fleet/gh* 2>/dev/null; echo "exit $?"'   # exit 1, no file: gh wrote no token to its home after a real request (7f review)
```
The token is in a shell variable and `gh`'s environment, never an argv. If the header is absent, G541 falls back (see there) and the owner says so.

**O7.9 At the first Anthropic launch of the production fleetd** (step 3's or step 8's first judge; SPIKE §14 item 4 as `fleet`).
```
sudo sh -c 'for f in /proc/[0-9]*/cmdline; do grep -qaFf /home/fleet/.config/fleet/accounts/owner.token "$f" 2>/dev/null && echo "$f"; done'
                                                        # nothing printed (the pattern comes from the file, never an argv)
sudo -H -u fleet sh -c 'cat ~/.cache/fleet/egress/*.jsonl 2>/dev/null | tail'             # no refused host
```

**O7.10 Toolchains, when the first project names an ecosystem** (DESIGN §4 Bootstrap; G543; G227). Each is the tool's own documented install, run as `fleet`, never on a repo's word:
```
sudo -u fleet -H npm install -g --prefix /home/fleet/.local npm@11       # npm ≥ 11.10 in ~/.local/bin
sudo -u fleet -H sh -c 'curl -LsSf https://astral.sh/uv/install.sh | sh' # uv in ~/.local/bin
sudo -u fleet -H sh -c 'curl -sSf https://sh.rustup.rs | sh -s -- -y --no-modify-path'   # cargo in ~/.cargo/bin; then DESIGN §15's .cargo/config.toml check
sudo systemctl --user -M fleet@ restart fleetd.service                    # the tools are read at start
```

**Upgrades** (every later deploy): `PATH=/usr/bin:$PATH fleet deploy`, which restarts fleetd itself since 2026-11-09 (DESIGN §8: a restart loses nothing, every attempt is replaced from its handoff; G385, ruled 2026-11-15: a `/fleet stop` survives it, so a stopped fleet comes up stopped until `fleet resume`; a pause does not). If `install` reports the unit differs, repeat O7.4's first three commands, then restart again (`sudo systemctl --user -M fleet@ restart fleetd.service`). Rollback: `sudo -u fleet ln -sfn <older version> ~fleet/.local/share/fleet/current` and restart; an older fleetd refuses a newer store (7b) rather than run on it.

## 4. Dependency graph and parallel groups

```
7a ──► 7c ──► 7d ──┐
7b                 ├──► O7 (owner)
7e ────────────────┤
7f ────────────────┘
7g ──► 7h
```
- 7f and 7g each add one line to `wire.ts`: serialize their implementations and commit by path. 7c and 7d both edit `src/cli/fleet.ts` (7c first). 7f also edits `fleet.ts` (`github-token set`): implement it before 7c's `fleet.ts` edit or after 7d's, never at the same time.
- S0 (start now): 7a, 7b, 7e, 7f, 7g; 7c's and 7d's test files may be written in S0 against §2.2.
- S1: 7c (after 7a); 7h (after 7g).
- S2: 7d (after 7c).
- Then the owner: O7.0–O7.8 need 7d, 7e and 7f; O7.1 and O7.7's S5 need only the `fleet` user and a running production fleetd (O7.4), so O7.1 can run today; O7.9 waits for an Anthropic launch; O7.10 for the first project with an ecosystem.
- Critical path: 7a → 7c → 7d → O7.2 → O7.4.

## 5. Who does each sub-item

| Sub-item | Test-writer | Implementer | Why |
|---|---|---|---|
| 7a runtime | Claude | Claude | shell shims, the build config, a cross-cutting flag; the integration runs `/usr/bin/node` from `/` |
| 7b store guard | Claude | `implement` | one check from failing tests |
| 7c stage | Claude | Claude | it decides what leaves the owner's tree; secret scan; many processes |
| 7d install | Claude | Claude; the orchestrator runs the integration | activation and rollback; runs a release end to end |
| 7e unit | Claude | Claude | small, but the verify filter is subtle |
| 7f GitHub | Claude | Claude; `implement` for the CLI wrapper from its tests | tokens, the credential path, issues |
| 7g toolchains | Claude | Claude | binds into sandboxes are security |
| 7h config.example | `scaffold` (JSON from the fixtures) | Claude review | mechanical data |

Local jobs cannot run `bwrap`, `/usr/bin/node` from `/` with the repo's addon, `systemd-analyze`, `git http-backend` or the staged release (their sandbox hides HOME); those cases are `test/integration/*.int.test.ts` and the orchestrator runs them. Each subagent gets its own scratchpad subdir; temp dirs only.

## 6. Gaps where DESIGN.md is silent (proposed defaults; building continues on the default)

- **G531. How a release runs TypeScript.** §2b names a release's contents, not its runtime. Proposed: the release runs `tsc`'s output (`fleetd/tsconfig.build.json`, `rootDir src`, `outDir dist`, the build failing on any error), started by `/usr/bin/node` through the shims; dev and every test keep tsx; no runtime dependency is added. Why not tsx in the release: Debian's Node has no TypeScript (`ERR_NO_TYPESCRIPT`), so tsx would be a runtime dependency with esbuild's 12 MiB binary, a transpile at every start and a cache in `/tmp`; the emitted tree ran from `/` under `env -i` while planning. The risk, code that runs under tsx but not as emitted JS, is small under `erasableSyntaxOnly`, and 7d's integration starts the emitted fleetd.
- **G532. A release's version.** Proposed: `<UTC yyyymmdd>-<first 12 hex of the commit>`; `fleet deploy` refuses a dirty tracked tree (untracked files are ignored, since `git archive` exports HEAD only), so a release is exactly one commit plus the pins in its `RELEASE.json`.
- **G533. A release's layout.** Proposed: §1's tree, mirroring the repo so every self-relative path holds unchanged; `bin/` holds the three shims and the pinned `claude`; pi in ESA's managed-install layout under `pi/install/` with fd and rg in `pi/bin/`, where ESA's `hostTool` looks first. No `test/`, no docs, no dev tools.
- **G534. How a release crosses from the owner to `fleet`.** §2b says `fleet deploy` installs a release in `fleet`'s home, but neither user can read the other's tree (§0). Proposed: the owner stages under `/var/tmp/fleet-stage-<12 hex>/ (random; created 0700 by a non-recursive mkdir, then opened to group `fleet`; the version is known only once staged)` (btrfs, so reflink copies; not `/tmp`, a tmpfs that would hold about 0.6 GiB in RAM), group `fleet`, dirs 0750 and files 0640/0750; then `sudo -H -u fleet <stage>/bin/fleet deploy install <stage>` copies it in; the staging dir is removed either way. The staged code runs as `fleet` only for the install, and it is the code that will run as `fleet` anyway. The only other reader is group `fleet` (the owner); nothing in it is secret (7c's scan).
- **G535. The pins and where they come from.** Proposed: `claude` = `MEASURED_CLAUDE_VERSION`, copied from the owner's `~/.local/share/claude/versions/<v>` (`--claude-from` overrides), its `--version` checked at stage and install and, as today, at every fleetd start; pi = root `package.json` `config.pi_version` (new, `"1.5.0"`), copied from the owner's managed install; ESA = the vendored copy whose `VENDORED.json` matches `config.esa_commit` and is clean; fd and rg = the host's (`fdfind` copied as `fd`), versions recorded in `RELEASE.json` but not pinned (pi needs only that they run); node = `/usr/bin/node`, its version and ABI recorded, the addon rebuilt from the exported source. A Debian Node major change means a new deploy (SPIKE §8).
- **G536. "Auto-update off".** Proposed: nothing to add. `claude` runs only on §11a's line, whose `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` turns the autoupdater off, behind a proxy that passes only the API host, and as a copy nothing points `~/.local/bin/claude` at; pi runs `--offline` in a network namespace and changes only by `pi update`, which nothing runs. The equivalence is from the docs, not measured here: 7a's test-writer confirms it on the docs' environment-variables page, and if it does not hold the fallback is `DISABLE_AUTOUPDATER=1` in the line's environment and the version probe's, one variable beyond §11a's list (4h's env pins then change). Either way the version can change only by a deploy, and the probe at start shows it.
- **G537. Where fleetd finds pi.** Proposed: `--pi-dir <dir>` → ESA `pi.install_dir`; the release shim passes `<rel>/pi/install`; absent, ESA's default stands (the owner's dev fleetd is unchanged).
- **G538. Activation, restart, rollback and old releases.** Proposed: install probes the release (`claude --version`, `pi --version`, `bin/fleetd --bogus` exiting 2 with its usage, which loads every module and the addon) before swapping `current` by rename; the restart is the owner's command, printed (DESIGN §8: a restart loses nothing); an older release refuses a store newer than it (7b) instead of running on it; releases are kept until the owner deletes them by hand (no prune command).
- **G539. The unit's values.** DESIGN names the three limits but no numbers. Proposed, for 32 CPUs and 60 GiB: `MemoryMax=24G`, `CPUQuota=1600%` (half the CPUs), `TasksMax=4096`; `Restart=on-failure`, `RestartSec=10s`, `RestartPreventExitStatus=2 75 78` (a usage error, a held lock or a newer store, 7b, does not loop); `TimeoutStopSec=90s` (shutdown's bounds are 3 s, 3 s and 30 s, G425); `UMask=0027`; `Environment=PATH=/usr/bin:/bin` (ESA's sandbox PATH and pi's `env node` come from it); `WantedBy=default.target`; no `KillMode`, no `MemorySwapMax`, and no sandboxing directives (in a user unit they need `PrivateUsers`, which would collide with bubblewrap's own user namespaces). systemd-oomd's 50 % pressure rule on every `user@` stays as the distribution ships it. The owner may change any number; O7.6 reads them back.
- **G540. Setting a GitHub token.** §2b names the file, not the command. Proposed: `fleet github-token set <account>`, `token set`'s code with the `.github` suffix and the same rules (stdin, 0600 by rename, the account must exist, nothing echoed), run as `fleet`; `readGithubToken` applies `readToken`'s file rules.
- **G541. Knowing a GitHub token's expiry.** A fine-grained token's lifetime is chosen at creation (up to a year), so mtime + 365 d (G440's rule for `setup-token`) would mislead. Proposed: once at start and daily, per account with a `.github` file, `gh api --include rate_limit` (no rate cost) with `GH_TOKEN`; its `github-authentication-token-expiration` header gives the date (O7.8 confirms the header on the real token); 401 raises `github-token:<a>`; within `token_expiry_warn_days` raises `github-token-expiry:<a>`; both to the engineer, as `token-expiry`; no header means no expiry warning; an unreachable GitHub is logged only. If O7.8 finds no header, the fallback is `fleet github-token set --expires <YYYY-MM-DD>` writing `accounts/<name>.github.expires`, decided then.
- **G542. The credential helper's host in tests.** Proposed: `credentialArgs` takes the base URL, default `https://github.com`, so production argv is unchanged and the integration test points it at a local smart-HTTP server; `url.<x>.insteadOf` cannot stand in, since git matches credentials against the rewritten URL.
- **G543. Toolchain lookup and binds.** G420 waited for config; DESIGN §12 has no key for it. Proposed: fleet's home dirs first (`~/.local/bin`, `~/.cargo/bin`), then today's; a tool's binds come from its realpath (npm's package root, uv's managed Pythons, `~/.rustup`), read-only, never `~/.cargo` whole (its `credentials.toml`) nor `~/.local` or `~`. Node stays `/usr/bin/node` (fleetd's own, and what pi and npm's `env node` find).
- **G544. `home_binds` that would expose a secret.** DESIGN §12's masks cover only fleetd's config and socket dirs. Proposed, refused at load with the place named: `.ssh`, `.gnupg`, `.config`, `.claude`, `.pi`, `.aws`, `.kube`, `.docker`, `run`, `logins`, `projects`, `.cache/fleet`, `.local/share/fleet` (the release is bound by fleetd itself where needed), each with its descendants and its ancestors (`.local`, `.cache`, `.local/share`); exactly `.cargo`; and any path whose last segment is `credentials`, `credentials.toml`, `.npmrc`, `.netrc`, `.git-credentials` or `.pypirc`.
- **G545. What `config.example/` holds.** Proposed: one of every file kind the loader reads, valid as shipped for this household (the owner `afward`, the scratch project step 8 uses), DESIGN §12's defaults written out in `policy.json`, and no secret or secret placeholder file. The owner edits the copy in `fleet`'s config dir, never the example.
- **G546. The owner's `fleet` and `git-remote-fleet`.** REMOTE-HELPER puts the helper "beside `fleet` in the release and on the owner's PATH", but the owner cannot read `~fleet/.local`. Proposed: the owner runs both from the checkout (`fleetd/bin/` shims, linked into `~/.local/bin`, O7.0), at whatever commit the checkout is on; the socket protocol's version check (attach) and `git_stream`'s refusals bound the skew, and `fleet deploy` prints a warning when the checkout's HEAD is not the release's commit after an install.
- **G547. Config reaching `fleet`.** Proposed: the release carries `config.example/`; the owner copies it with `sudo -u fleet cp -rn` (no clobbering) and edits with `sudoedit`; secrets go in only through `fleet router-key set`, `token set` and `github-token set`, run as `fleet` from the release with stdin from the owner's side (O7.3).
- **G548. BUILD-PLAN's two path-remote rows.** "The owner's push into a group-shared bare clone and `fleet`'s gc after it" and "`safe.directory` with a trailing `/*`" predate git through fleetd. Proposed: O7.7 keeps both in their new form (the push goes through the helper and gc runs as `fleet` on a 0700 clone; `safe.directory` must be absent and a path fetch must fail), and the orchestrator rewords the BUILD-PLAN row when it records the result (REMOTE-HELPER's own §13/§15 note says the same).
- **G549. fd is not on the host.** Proposed: `fleet deploy stage` refuses without `fd` or `fdfind` and names `sudo apt install fd-find`; it never downloads one.
- **G550. Device groups for `diagnostics`.** FLEET-USER notes `fleet` needs `render` and `video` for the diagnostics prefix set (§6). Proposed: not added in step 7, since no example type declares `diagnostics`; the first type that does adds `sudo usermod -aG render,video fleet` to its own checklist.
- **G556. verify needs a user manager** (7e's test-writer, measured 2026-11-05). `systemd-analyze --user verify` exits 1 with `Failed to initialize manager` when `XDG_RUNTIME_DIR` is unset (`env -i`, `sudo -u`), and its stderr names the unit by path (`<path>:<line>:`) or by name (`fleetd.service:`). 7e's verify tests skip, visibly per test, when `systemd-analyze` is absent or `XDG_RUNTIME_DIR` is unset; filters match both forms. O7.4 sets `XDG_RUNTIME_DIR` (G557).
- **G557. O7.4 under sudo** (7e's test-writer): `sudo` drops `XDG_RUNTIME_DIR`, so a verify piped to `grep fleetd.service` printed nothing on failure; O7.4 now sets it and checks the exit.
- **G536 confirmed** (7a's test-writer, 2026-11-05, https://code.claude.com/docs/en/env-vars.md): `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` disables "nonessential network traffic: auto-updates, telemetry, error reporting, …"; `DISABLE_AUTOUPDATER` is narrower (background updates only). §11a's line already sets the former, so auto-update is off; a manual `claude update` still works, and nothing runs one.
- **G553. Shims never run a checkout's dist/** (orchestrator ruling, from 7a's test review): a shim runs `dist/` only when `RELEASE.json` is beside its real release dir, and `src/` through tsx otherwise, so a stale `dist/` left by a manual `npm run build` is never run by the owner's dev shims.
- **Rulings during the 2026-11-05 build (orchestrator; detail in each test file's header):** G558 the stage's secret scan matches the contents of the config dir's secret files and the repo/config paths, not token shapes; G559 a failed stage removes `out`; G560 symlinks copied verbatim; `bin/claude` is 0750 (G534); G561 a refused `.github` file is never sent to gh and raises `github-file:<a>`; G562 one account's probe failing doesn't stop the others; G563 the credential integration forge is HTTPS; G564 every tool bind checked by realpath against G544; G565 rustup found in fleetTools' dirs; G566 agent `home_binds` realpath-checked in EsaBackend at launch (they reach ESA, not bwrap.ts) plus a bwrap.ts guard; a tool's dir bind is decided by the dir's realpath; G567 writable binds over toolchain places and their ancestors refused; G568 `.local/share/uv`, `.claude.json`, `.local/share/keyrings`, `.vault-token`, `.yarnrc.yml`, `.gitconfig` join G544; the package-root rule covers any `node_modules/<name>/` tool (pnpm).

**GitHub tokens per owner, 2026-11-05 19:05 -06:00 (owner's ruling, option A; DESIGN §2b):** G608 `accounts/<a>@<org>.github` serves that org's projects, `<a>.github` every other (2975dc1, 55deab4). G609 on a private repo a fine-grained token's rollup is refused (measured), so the CI wait reads commit statuses and Actions jobs then (325d106, cc2945e; both reviewed). Tokens need Contents RW, Pull requests RW, Commit statuses R, Actions R. O7.3 gains the NVorbis line; a release older than cc2945e has no `--owner`.
