// eco.ts: the shared types of 6b's bootstrap (STEP-2-PLAN §2.6 "Ecosystem", §3 6b; DESIGN §4 Bootstrap).
// TYPES ONLY: written by 6b's test-writer as the stub the per-ecosystem drivers are fanned out from
// (pnpm, cargo, uv, pip to local `implement` jobs; npm is Claude's exemplar). The rules each driver must meet
// are pinned in the headers of test/runners/bootstrap/<eco>.test.ts; the orchestration (index.ts), the policy
// partition (policy.ts), the toolchain check (toolchain.ts) and resync (resync.ts) in theirs.
//
// A driver is pure: it reads the worktree (manifests, lockfiles, a repo's config files) and returns argv and
// env; it never spawns. index.ts runs its steps through 6a's ScriptRunner: resolve and fetch on the net line
// (the egress proxy passes only `allow`), build on the script line (no network), each with the root task as
// the report's task. fleetd's flags and env carry the policy, never the repo's files.

import type { MergeConfig } from '../../config/types.ts';

export type EcoName = 'npm' | 'pnpm' | 'cargo' | 'uv' | 'pip' | 'gradle';

/** The fleet's own tool binaries, absolute (DESIGN §2b, §4 Toolchains). Absent: the fleet lacks the tool. */
export interface Tools {
  node?: string;
  npm?: string;
  pnpm?: string;
  cargo?: string;
  uv?: string;
  python?: string;
  /** Java 21 (Gradle 8 cannot run on the default 25). */
  java?: string;
  /** The Android SDK: a directory, not a binary (D-P10). */
  androidSdk?: string;
}

/** What the fleet has installed, for toolchain.ts (versions as the tools print them, no leading `v`). */
export interface FleetToolchains {
  node: string[];
  python: string[];
  /** rustup's toolchain names, e.g. `1.90.0`, `stable`. */
  rust: string[];
  /** Package managers by name: `{ npm: '11.21.1', pnpm: '10.34.7' }`. */
  managers: Record<string, string>;
}

export interface EcoCtx {
  /** The root's worktree, real path; every step's cwd. */
  worktree: string;
  /** `<paths.pkg>/<project key>/<eco>`, absolute; fleet-owned (DESIGN §4 Caches). */
  cache: string;
  /** uv and pip: fleetd's find-links dir, filled by fleetd's own downloads (G144). */
  findLinks: string;
  tools: Tools;
  merge: MergeConfig;
  /** policy.json min_release_age_days. */
  minReleaseAgeDays: number;
  /** Epoch ms, from the clock: for a tool that takes an absolute cutoff. */
  now: number;
  /** Packages a person approved (a bootstrap ask's build-script or sdist-only findings): built as if listed. */
  approved?: string[];
}

export interface Step {
  /** The phase's step name (`resolve`, `fetch`, `build`, `build-2`, ...); index.ts prefixes the ecosystem. */
  name: string;
  /** argv[0] is absolute: a Tools path, or a binary inside the worktree (a venv's python). */
  argv: string[];
  /** The env the step needs on top of the runner's PATH and HOME. Never a copy of fleetd's process env. */
  env: Record<string, string>;
  /** Repo-relative lockfiles the step may rewrite (a resolve's); nothing else may change a tracked file. */
  lockfileOk?: string[];
  /** A merge.json network_exceptions package's build, or a fetch step of fleet's own (gradle's fetch-dist): it runs
   * on the net line with these hosts added. */
  hosts?: string[];
  /** A fetch step that needs no network (gradle's fetch-capacitor): it runs on the script line, never the net line. */
  offline?: true;
}

/**
 * What a driver's policy() reports from the lockfile (and repo config), raw: listed build_scripts and
 * network_exceptions packages are reported too; policy.ts judges them.
 * - git, url, path (outside the worktree), index (a registry other than the ecosystem's, or one the repo
 *   declares), option (a repo-file option that changes how the tool fetches, e.g. pip's --no-binary): refused.
 * - build-script (a package whose install runs its code), sdist-only (Python: building runs its backend),
 *   config (a repo config file whose precedence over fleetd's flags is unchecked): an ask unless listed.
 */
export type FindingKind = 'git' | 'url' | 'path' | 'index' | 'option' | 'build-script' | 'sdist-only' | 'config';
export interface PolicyFinding { kind: FindingKind; package: string; detail: string }

/** A file fleetd downloads itself into findLinks (uv's sdists, G144): the URL and hash the lockfile lists. */
export interface Download { url: string; sha256: string; file: string }

/**
 * How the build, workers and test runs see the cache (G143): a tmpfs at each `tmpfs` dir, then each `ro` dir
 * bound read-only (inside a tmpfs, or on its own for a tool that runs from a read-only root). Only dirs that
 * exist are bound; fleetd never creates a tool's bucket dirs (uv writes markers into the ones it makes).
 */
export interface CacheLayout { tmpfs: string[]; ro: string[] }

export interface Ecosystem {
  readonly name: EcoName;
  /** The registry hosts the net line passes, `host:443` (G49). */
  readonly allow: readonly string[];
  /** The manifest and lockfile names a resync watches when merge.json lists no inputs. */
  readonly inputs: readonly string[];
  /** The repo-relative lockfiles a resolve may write. */
  readonly lockfiles: readonly string[];
  /** The Tools it runs; one absent fails the bootstrap with an owner issue (toolchain.ts). */
  readonly tools: readonly (keyof Tools)[];
  detect(worktree: string): boolean;
  /** Net line, cache rw: update the lockfile only, no package code (the release age applies here). */
  resolve(c: EcoCtx): Step[];
  /** Net line, cache rw: download what the lockfile lists, no package code. */
  fetch(c: EcoCtx): Step[];
  /** Script line, cache as readOnlyCache: install and run the listed packages' build code offline. */
  build(c: EcoCtx): Step[];
  readOnlyCache(c: EcoCtx): CacheLayout;
  /** Before the resolve: findings about repo files the resolve itself would read and act on (cargo's
   * .cargo/config.toml, whose rustc-wrapper runs under `cargo update`). Judged like policy(); a finding
   * approved here is not asked again when policy() reports it too. */
  preflight?(c: EcoCtx): Promise<PolicyFinding[]>;
  /** After resolve, before fetch. */
  policy(c: EcoCtx): Promise<PolicyFinding[]>;
  /** After the fetch, before downloads and the build: findings only the fetched files show (pnpm: the store
   * index's requiresBuild, which lockfile v9 no longer records). Judged like policy(). */
  fetched?(c: EcoCtx): Promise<PolicyFinding[]>;
  /** uv: what fleetd downloads into findLinks after the policy passes and before the build. */
  downloads?(c: EcoCtx): Promise<Download[]>;
  /** uv: a failed no-build resolve that needed a build (a new sdist-only dependency, G144) is a finding. */
  resolveFailure?(output: string): PolicyFinding | null;
}
