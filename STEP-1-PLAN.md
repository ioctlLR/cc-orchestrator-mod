# Step 1 plan: fleetd core

Agent-only document (no human section, per `~/.claude/user-memory/project-docs-format.md`). The owner's view of progress is BUILD-STATUS.md.
What changed: created 2026-10-19 22:38 -05:00 by the step 1 planning subagent.

Scope: BUILD-PLAN.md step 1, items 1 to 7, as DESIGN.md §16 step 1 defines them. Work follows BUILD-STATUS.md's process (test-writer, test review, implementer, implementation review, final review, commits). Each item below gives the test-writer its files, its seams, its test cases (with the DESIGN.md section each one rests on) and its fixtures. "Item" and "sub-item" (4a, 5c, ...) are this plan's units of work; DESIGN.md §0 is the vocabulary for everything else. In code, identifiers are free; in prose, briefs and test names, use §0's terms: attempt (never "job" for fleetd's own unit; "ESA job" only for ESA's), lease (the router's only; the daemon has a "daemon lock"), hold is not park, ask is a permission ask, grant is a type-scope approval, performer, function, attachment, observation, monitor.

<!-- agents: read the whole file. -->

## 0. Facts found while planning (load-bearing)

- **ESA's `dist/` is stale.** `dist/index.js` was built 2026-10-18 15:40; `src/engine.ts` (R16, `project_config`) changed 2026-10-19 17:15. `dist/` is gitignored. Run `npm --prefix ../../external-subagents run build` before `npm install` in `fleetd/`, and again whenever ESA changes (item 1 makes this a script).
- **ESA exports.** `package.json` `exports: { "./core": "./dist/index.js" }`, no `types` condition; NodeNext finds `dist/index.d.ts` beside it. `dist/*.js` import only `node:*` builtins and relative files, so a `file:` link needs nothing else at runtime. `src/index.ts` exports: `Engine, EngineOptions`; `loadConfig, routerApiKey, DEFAULT_CONFIG, RouterKey, Config, ConfigOverrides, JobKind, OnBusy, HomeBind`; `RouterClient, RouterError, RouterAuthError, Lease, LeaseSummary, RouterStatus, ServerModel, Wanted`; `LeaseKeeper, SharedLease, ...`; `ModelProxy, ALLOWED_PATHS, isAllowed`; `bwrapArgs, SandboxSpec`; all of `types.ts`; `presetResult`; `JobFailure, errorClass`. Not exported: `merge`, `validateProfiles`, `validateRest`, `expandHome`, `Profile` (the profile type: `{ model, kinds?, thinking?, sampling?, description? }`, copy it), and `test/fake-router.ts`.
- **`new Engine({ config })` is network-free and does not validate `config`** (the constructor skips `validateProfiles`/`validateRest` when `config` is passed). It sets `engine.router = new RouterClient(cfg.router.url, fetch, () => routerApiKey(cfg))`. fleetd validates its engine config by building it with `loadConfig({ userFile: <a path that does not exist>, overrides })`: ENOENT yields no user config, so the result is `DEFAULT_CONFIG` merged with fleetd's overrides, `~` expanded, profiles and the rest validated, and `~/.config/external-subagents` never read. Set `pi.extra_extensions: []` explicitly (the default names `~/src/pi-context-nudge/...`, which exists in the owner's home; arrays replace in ESA's merge).
- **Router key behaviour (`config.ts` `routerApiKey`, `router.ts`).** The key function runs `/bin/sh -c <api_key_cmd>` at the first router call, not at engine creation. `ESA_ROUTER_API_KEY` is read from `process.env` at that call and wins, so deleting it from `process.env` at fleetd startup is sufficient. A failing or silent command throws a plain `Error` ("external-subagents: router.api_key_cmd failed ..." / "printed nothing") before any HTTP request, and is not cached, so a key set later is picked up on the next call with no restart. A successful read is cached for the engine's life, so a rotation needs the restart DESIGN §8 already prescribes. A 401, or a 403 with `insufficient_scope`, throws `RouterAuthError` (a `RouterError` subclass, with `status`). Unreachable throws `RouterError` without `status`; a non-200 throws `RouterError` with `status`. `RouterClient` reads use no retries and a 15 s timeout.
- **`engine.router` surface (R9):** `status()` = `GET /router` (typed `RouterStatus`: `status, gpu_status, instances (port→model), model_gpus?, models?{inflight,slots,queued,idle_s,leases}, lease_queue?`), `serverStatus()` = `GET /status` (returns `Record<string, unknown>`, untyped), `models()` = `GET /v1/models` `data[]` (`ServerModel`: `id, context_length?, max_model_len?, meta?.n_ctx, architecture?.input_modalities, reasoning_effort?`), `listLeases()`, static `RouterClient.resident(status)`.
- **The real `/status` shape** (llama-router `src/router.py` `status_report`, README "GET /status"): top level `status, lifecycle, gpu_status{<gpu>: state}, num_gpus, queue{depth}, models, lease_queue, footprint, replicas (null with ?stats=0), time`. Per model: `state (ready|loading|unloaded), engine, gpus[], ports[], inflight, slots (int | null: null when llama-server picks the count), queued, idle_s, leases[], protected? {reason,until,idle_until}, waiting_for?, recent {decode_tok_s, prefill_tok_s, decode_n, prefill_n} | null, footprint{...}`. Per replica: `port, model, engine, gpus, inflight, ok|error, stats { phase, tok_s, prefill_tok_s, processing, queued, slots { total, busy, [ { n_ctx, phase, tokens, fill } ] }, kv_fill, totals, draft?, extras }`.
- **ESA's `test/fake-router.ts` `/status` is not that shape**: it returns `{ slots: { "local-a": { busy: 0, total: 1 } }, queue_depth: 0 }`, hard-coded, and `handle` is private. Its `/router` does carry `models: modelFacts` (settable, `slots` included), `/v1/models` is settable through `models`, `apiKey` makes every route 401 without the key, and `credentials[]` records what each request sent. Item 7 therefore wraps it (§3, 7b) and proposes R17 to ESA (§7, G27).
- **Toolchain on this host:** Debian `/usr/bin/node` v22.22.1 (type stripping is on by default in 22.18+, but use `tsx` as BUILD-STATUS says), headers at `/usr/include/node/node_api.h`, gcc, make, python3, `/usr/bin/node-gyp`, `/usr/bin/flock` (util-linux 2.41.3), `unshare`, `setpriv`, `newuidmap`, bwrap 0.11.1. ESA's devDeps: `typescript` 7.0.2 (`tsc` is the native compiler), `tsx` ^4.23, `@types/node` ^22.18.
- **A second uid without root works here:** `/etc/subuid` has `afward:100000:65536`, and `unshare --user --map-root-user --map-auto sh -c 'setpriv --reuid=1 --regid=1 --clear-groups id'` runs as inner uid 1, which `/proc/self/uid_map` (`0 1000 1`, `1 100000 65535`) maps to outer uid 100000. A server outside the namespace sees that peer as uid 100000 (to confirm in the item 6 check). This is how item 6 tests a refused peer with one login.
- **The owner's home is 0750** (DESIGN §2b), so a process running as outer uid 100000 cannot read the repo: the second-uid client in item 6's test must be `node -e '<inline script>'` (`/usr/bin/node` is world-readable), and the socket must live in a world-searchable temp dir.
- **A model with one slot gets `max_parallel` 0 by the default rule** (`slots - 1`, §5). BUILD-STATUS says Flash-Next has one slot. See G24.

## 1. Package layout (item 1)

```
fleetd/
  package.json  tsconfig.json  binding.gyp      (.npmrc is at the repo root, §1 As built)
  native/fleet_native.c            SO_PEERCRED addon (item 6a)
  src/
    main.ts                        daemon entry (fleetd)
    cli/fleet.ts                   `fleet` command: `router-key set` in step 1
    daemon/args.ts paths.ts lock.ts lifecycle.ts
    domain.ts                      shared enums and ids (below)
    util/clock.ts log.ts json.ts atomic-write.ts
    config/types.ts schemas.ts load.ts watch.ts refs.ts users.ts
    store/schema.sql.ts migrate.ts store.ts tasks.ts pipelines.ts attempts.ts asks.ts attachments.ts issues.ts endpoints.ts misc.ts
    templates/registry.ts validate.ts states.ts engine.ts routing.ts ladder.ts delta.ts ports.ts
    policy/classify.ts paths.ts bash.ts evaluate.ts citations.ts gate.ts keys.ts
    socket/server.ts protocol.ts peer.ts handlers/*.ts
    router/esa-config.ts router-key.ts monitor.ts discovery.ts limits.ts swaps.ts status-types.ts
  test/
    helpers/  fixtures/  config/ store/ templates/ policy/ socket/ router/ daemon/ live/
```

`fleetd/fleetd.js` and `fleetd/fleet-tail.js` (spike) are deleted in item 1's scaffold commit; DESIGN §14 keeps them as history in git.

**package.json**

```json
{
  "name": "fleetd", "version": "0.1.0", "private": true, "type": "module",
  "engines": { "node": ">=22.18" },
  "bin": { "fleetd": "./src/main.ts", "fleet": "./src/cli/fleet.ts" },
  "scripts": {
    "esa:build": "npm --prefix ../../external-subagents run build",
    "native": "node-gyp rebuild --nodedir=/usr",
    "check": "tsc -p .",
    "test": "node --import tsx --test 'test/**/*.test.ts'",
    "test:live": "FLEET_LIVE_ROUTER=1 node --import tsx --test 'test/live/*.test.ts'",
    "start": "node --import tsx src/main.ts"
  },
  "dependencies": { "external-subagents": "file:../../external-subagents", "zod": "^4.6.7" },
  "devDependencies": { "typescript": "^7.0.2", "tsx": "^4.23.15", "@types/node": "^22.18.0" }
}
```

- **As built (2026-10-20 08:03 -05:00), replacing the symlink plan:** the repo root is an npm workspace (`package.json` `workspaces: ["fleetd"]`, `.npmrc` `nodedir=/usr`), so every dependency lands in the root `node_modules/`, and the root `postinstall` (`scripts/vendor-esa.mjs`) replaces `node_modules/external-subagents` with a copy of ESA's `package.json`, `dist/` and `test/fake-router.ts`. Why: ESA's sandbox mounts an empty tmpfs on HOME and ro-binds only the main checkout's root `node_modules` into a job's worktree (ESA `sandbox.dep_dirs`, user config only), so a symlink to `../external-subagents`, or a `fleetd/node_modules`, would be dead inside a local-model job. Install from the repo root: ESA's `npm run build`, then `npm install`; after an ESA change, `npm run esa:build` in `fleetd/` rebuilds and re-copies. `helpers/router-fake.ts` imports the fake router from `node_modules/external-subagents/test/fake-router.ts`, not by a path into `../external-subagents`.
- Path dependency: `file:../../external-subagents` from `fleetd/` (repo `cc-orchestrator-mod/fleetd` → `src/external-subagents`); npm also installs ESA's own dependencies at the root. Order: `npm run esa:build` (or the same command by hand on a fresh clone), then `npm install`. The bins run through `tsx` in dev (`#!/usr/bin/env -S node --import tsx`); step 7's `fleet deploy` decides how a release runs them.
- zod is proposed as the one other dependency (G1): config files and socket bodies are validated by schema, and the zod schemas are mechanical work for local models. ESA already depends on zod ^4, same major.
- `binding.gyp` at the package root makes `npm install` (run at the repo root, which builds the workspace) build the addon with node-gyp; the repo root's `.npmrc` holds `nodedir=/usr` so it builds offline against Debian's headers (this is also BUILD-PLAN step 0's "node-gyp with `--nodedir=/usr` offline" for our own addon). Item 6a decides whether to keep node-gyp or build with plain `cc` (§6): kept node-gyp (2026-10-20, SPIKE.md §8).

**tsconfig.json** (ESA's settings, so the same `tsx`/strip-types rules hold):

```json
{ "compilerOptions": { "target": "ES2023", "module": "NodeNext", "moduleResolution": "NodeNext", "strict": true,
    "noEmit": true, "allowImportingTsExtensions": true, "rewriteRelativeImportExtensions": true,
    "erasableSyntaxOnly": true, "verbatimModuleSyntax": true, "skipLibCheck": true, "types": ["node"],
    "noUncheckedIndexedAccess": true },
  "include": ["src", "test"] }
```

`erasableSyntaxOnly` forbids enums, namespaces and constructor parameter properties: use string-literal unions and `as const` arrays. Relative imports carry `.ts`.

**Test layout.** `node --test` with `tsx`; every test file is `test/<area>/<name>.test.ts`. Helpers:

- `helpers/tmp.ts`: `tmpDir()` per test, removed in `after`.
- `helpers/clock.ts`: `FakeClock implements Clock` (`now()`, `setTimeout`, `setInterval`, `clearTimeout`, `advance(ms)`); every time-dependent module takes a `Clock` (liveness sweeper, monitors, aged-ask issues).
- `helpers/store.ts`: `memoryStore()` = `Store.open(':memory:')` migrated.
- `helpers/config-tree.ts`: `writeConfigTree(dir, spec)` writes a config dir from a JS object (accounts, endpoints, agents, templates, loops, policy, projects, merge files, esa-profiles), so tests state their config inline; plus `fixtures/config/basic/` as a complete valid tree.
- `helpers/fake-ports.ts`: records every effect the template engine emits (item 4) and lets a test answer them.
- `helpers/router-fake.ts`: `RouterFake` (item 7b): starts ESA's `FakeRouter` (imported from the vendored copy under the root `node_modules/external-subagents/test/fake-router.ts`, §1; tsx runs it) and an HTTP front on its own port that answers `GET /status` from a settable object in the real router's shape and forwards everything else to the FakeRouter (headers included, so `apiKey` still applies there). The front enforces the FakeRouter's `apiKey` on its own `/status` too (401 `invalid_api_key` without it, recorded in the same `credentials` list), so 7b's wrong-key test cannot pass through the one route the wrapper serves.
- `helpers/socket-client.ts`: `call(socketPath, name, body)` over `http.request({ socketPath })`, as the mod's `$.http.fetch({ socketPath })` does.
- `helpers/userns.ts`: `canMapSecondUid()` and `runAsSecondUid(script, env)` (`unshare --user --map-root-user --map-auto setpriv --reuid=1 --regid=1 --clear-groups /usr/bin/node -e <script>`); tests that need it skip with a reason when it is unavailable.

**Daemon entry, paths and the daemon lock** (`src/main.ts`, `daemon/*`).

- Flags (G2): `--state-dir <dir>` (default `~/.cache/fleet`), `--config-dir <dir>` (default `~/.config/fleet`), `--socket <path>` (default `~/run/fleetd.sock`; with `--state-dir` given and no `--socket`, `<state-dir>/run/fleetd.sock`), `--dev` (G9). `~` is the running user's home.
- Derived paths (`daemon/paths.ts`, one function, pure): db `<state>/fleetd.sqlite`, daemon lock `<state>/fleetd.lock` (DESIGN §11a), ESA state `<state>/esa`, tasks `<state>/tasks`, worktrees `<state>/worktrees`, workers `<state>/workers`, chats `<state>/chats`, parcels `<state>/parcels`, pkg `<state>/pkg`; router key `<config>/router.key`.
- Startup order (`daemon/lifecycle.ts`), each step a test (item 1b): parse args → create state dir (0750) → **take the daemon lock; if held, print "fleetd already running (lock <path>)" to stderr and exit 75** → `delete process.env.ESA_ROUTER_API_KEY` → load config (item 2; invalid files are reported, never fatal, G3) → open and migrate the store → build the ESA engine config and engine (item 7a) → start monitors (7b) → create the socket dir (0750) → **only now** unlink a stale socket and listen → chmod socket 0660 → log "listening". The lock comes before the unlink so a second start can never remove a live daemon's socket.
- Shutdown on `SIGTERM`/`SIGINT`: stop accepting, close the server, stop monitors and sweepers, close the db, unlink the socket, exit 0. The daemon lock is released by the kernel when the process exits.
- **Daemon lock with no dependency:** `fs.openSync(lockPath, 'a', 0o640)` (libuv opens with `O_CLOEXEC`, so no child inherits it), then `spawnSync('/usr/bin/flock', ['--exclusive', '--nonblock', '3'], { stdio: ['ignore', 'ignore', 'pipe', fd] })`. `flock(1)` locks fd 3, which in the child refers to the parent's open file description; a `flock(2)` lock belongs to the open file description, so it outlives the child and lasts until fleetd's fd closes (at exit). Exit status 0 = locked, 1 = held elsewhere, anything else = an error to report. Keep the fd in a module-level variable for the process's life; write the pid into the file after locking, for humans only. If item 1b's tests show this does not hold, the fallback is the native addon's `flock(fd, LOCK_EX | LOCK_NB)` (§6), not a lock file with a pid check.

## 2. Seams (interface sketches)

These are the contracts between items. A test-writer may rely on them; an implementer may add, not change, without updating this section.

### 2.1 `src/domain.ts`

```ts
export const TASK_STATES = ['queued','ready','assigned','running','done','failed','dep-failed',
  'needs-input','needs-approval','escalated','cancelled'] as const;          // DESIGN §4 States
export type TaskState = typeof TASK_STATES[number];
export const TERMINAL: ReadonlySet<TaskState> = new Set(['done','failed','cancelled']);
export const PARKED: ReadonlySet<TaskState> = new Set(['needs-input','needs-approval']);   // §0 park
export type Fn = 'produce' | 'check' | 'revise' | 'act' | 'spawn' | 'join';               // §4 Templates
export type Performer =
  | { kind: 'agent'; type: string } | { kind: 'judge' } | { kind: 'script'; name: string }
  | { kind: 'user' } | { kind: 'external'; name: string };
export type Outcome = 'done' | 'blocked' | 'gave-up';                                     // §4 Outcomes, X6
export type Decision = 'accept' | 'send-back' | 'spec-revision' | 'escalate';             // §10 fleet_verdict
export type RoundName = 'test' | 'review' | 'qa';                                         // §4 Record
export type WaitClass = 'patient' | 'urgent';
export type Rung = 'fleetd' | 'judge' | 'fable' | 'user';                                 // §4 Escalation
export type AttemptFailure = 'gave-up' | 'active-time' | 'loop' | 'died' | 'no_result' | 'session_cap' | 'harness';
export type DirectEscalation = 'fleet_escalate' | 'blocked' | 'rounds' | 'attempts' | 'target-conflict';
export type TaskId = number; export type AccountName = string; export type ProjectKey = string; // "<source>/<org>/<repo>"
export interface Citation { path: string; lines?: [number, number][]; seconds?: [number, number][];
  region?: [number, number, number, number]; rev?: string; note?: string }                   // §4a
export interface CitationGroup { header: string; citations: Citation[] }
```

### 2.2 Config types (`config/types.ts`; zod schemas in `config/schemas.ts` mirror them; DESIGN §12)

```ts
export interface AccountConfig { name: string /* file stem */; names: string[]; wait_class: WaitClass; engineer?: true;
  unix_user?: string; config_dir: string; neutral_cwd: string; chat_model?: string;
  issue_chats: { max_open: number; idle_s: number };
  anthropic: { rate: { rpm?: number; tpm?: number };
    budget: { windows: { span_s: number; weighted_tokens: number }[]; usd_per_day?: number };
    pacing: { base_ms: number; max_ms: number } } }
export interface ResolvedAccount extends AccountConfig { uid?: number }   // uid resolved from unix_user (G8)
export interface LocalModelConfig { max_parallel?: number; max_total?: number; speed_class?: string;
  quality_class?: string; vision?: { min_px: number } }
export interface EndpointsConfig {
  'llama-router': { backend: 'esa'; base_url: string; models: Record<string, LocalModelConfig>;
    monitor?: { router_poll_ms?: number; status_poll_ms?: number; down_after?: number } };   // monitor: G23
  anthropic: { backend: 'claude'; auth: 'oauth-token'; models: Record<string, { token_weight: number }> } }
export interface AgentType { name: string; model?: string; profile?: string; system_prompt_file: string; tools: string[];
  bash_prefixes?: string[]; diagnostics?: true; network?: true; home_binds?: { path: string; writable?: boolean }[];
  mcp: string[] /* "server:tool" */; skills: string[]; effort?: string; git?: true; active_ms?: number;
  max_questions?: number; scope: 'project' | 'global'; local_equivalent?: string;
  grey?: string[] /* G12 */ }
export type Backend = 'claude' | 'esa';   // derived: model → claude, profile → esa; exactly one of them
export interface LoopsConfig { seq_max_len: number /*k=4*/; seq_repeats: number /*r=3*/; error_streak: number /*4*/;
  no_progress_ms: number /*10 min*/; ngram: { min_output_tokens: number /*16000*/; n: number; window: number; threshold: number } }
export interface PolicyConfig { ask_issue_after_ms: number; attachment_expiry_polls: number; poll_interval_ms: number /* G6 */;
  stop_ignored_denies: number; defaults: { max_attempts: number /*2*/; rounds: Record<RoundName, number> /*3,3,2*/;
    active_ms: number /*45 min*/; priority: number /*0*/ };
  retention_days: number; stale_days: number; haiku: { input_tokens: number /*8000*/ }; citation_header_words: number /*40*/;
  swap_quantum_ms: number /*10 min*/; yield_min_hold_ms: number /*120 s*/;
  wait_classes: Record<WaitClass, { max_wait_ms: number }> /* urgent 5 min, patient 30 min */;
  parcel_caps: { total_bytes: number; file_bytes: number; items: number }; token_expiry_warn_days: number;
  min_release_age_days: number; executable_config: string[] }
export interface ProjectConfig { key: ProjectKey /* from the path */; account: AccountName; forge_remote?: string; checkout?: string }
export interface MergeConfig { target: string; unit_test: string; ecosystems: string[]; inputs: string[];
  build_scripts: string[]; network_exceptions: { package: string; hosts: string[] }[];
  land: 'pr' | 'build'; build?: string; remote?: string; ci_checks?: string[]; approval: 'standing' | 'report' }
export interface EsaProfile { model: string; kinds?: ('code'|'research')[]; thinking?: ThinkingLevel /* ESA's levels: off|minimal|low|medium|high|xhigh|max */; sampling?: Record<string, unknown>; description?: string }
export interface FleetConfig {
  accounts: Map<AccountName, ResolvedAccount>; endpoints: EndpointsConfig; agents: Map<string, AgentType & { backend: Backend }>;
  templates: Map<string, TemplateDef>; loops: LoopsConfig; policy: PolicyConfig;
  projects: Map<ProjectKey, ProjectConfig & { merge?: MergeConfig }>; esaProfiles: Record<string, EsaProfile>;
  skills: Map<string, string> /* name → path */; errors: ConfigError[] }
export interface ConfigError { file: string; message: string; kind: 'parse' | 'schema' | 'ref' | 'rejected' | 'io' }
export interface ConfigSource {               // config/watch.ts
  current(): FleetConfig;                     // last good snapshot (G3)
  on(ev: 'change', fn: (cfg: FleetConfig, changedFiles: string[]) => void): void;
  close(): void }
export function loadConfig(dir: string, deps: { users: UserResolver; fleetUid: number; dev: boolean }): FleetConfig;
export interface UserResolver { uidOf(user: string): number | undefined }   // getent passwd (G8); fake in tests
```

### 2.3 Store (`store/*`; DESIGN §8; `node:sqlite` `DatabaseSync`)

Schema (sub-item 3a writes it as one migration; JSON columns are TEXT holding JSON; times are INTEGER ms since epoch):

```
meta(key PK, value)                                   -- schema version via PRAGMA user_version
accounts(name PK, wait_class, engineer INT, unix_user, uid INT, updated_at)            -- mirrored from config
projects(key PK, account, forge_remote, checkout, updated_at)
pipelines(root PK REFERENCES tasks(id), template, template_def JSON, account, parent_task, state CHECK(open|closed|cancelled),
          rounds JSON {test,review,qa}, round_limits JSON, last_gate_commit, implicit_parent INT,
          waiting_reapproval INT DEFAULT 0, stale_marked_at, created_at, closed_at)
tasks(id INTEGER PK, project, template, node, function, root REFERENCES tasks(id), parent, seq INT,
      performer JSON, agent_type, model, judge CHECK(project|general|NULL),
      state, state_reason, trigger JSON, attempt INT DEFAULT 0, failed_attempts INT DEFAULT 0, max_attempts, priority,
      worktree, branch, in_artifacts JSON, out_artifacts JSON, budget_active_ms, created_by, handoff JSON,
      notes JSON, carry_snapshot INT, rollback_to, created_at, updated_at, started_at, ended_at)
task_deps(task, dep, PRIMARY KEY(task, dep))
task_events(id PK, task, at, from_state, to_state, reason)                           -- state history (§9 task detail)
attempts(id PK, task, n, state, endpoint, model, account, agent_type_def JSON, template_def JSON,
         outcome, ended_by, error_class, failure JSON, handoff JSON, nudges INT, policy_violations JSON,
         active_ms INT, started_at, ended_at, UNIQUE(task, n))
sessions(id PK, attempt, seq, esa_job, engine_session_id, conversation_id, started_at, ended_at)
snapshots(id PK, attempt, seq, ref, tree, created_at)                                -- written from step 2
tool_calls(id PK, attempt, session, seq, tool, input JSON, verdict, reason, result JSON, is_error INT, started_at, ended_at)
questions(id PK, task, attempt, question, citations JSON, rung, state CHECK(open|answered|withdrawn), answer JSON,
          answered_by, raised_at, answered_at)                                       -- fleet_ask (§6 Questions)
asks(id PK, task, attempt, tool, input JSON, input_key, scope_key, reason, routed_to, state CHECK(pending|approved|denied|withdrawn),
     scope CHECK(once|task|type|NULL), answered_by, deny_reason, raised_at, answered_at, issue_raised_at)
approvals(id PK, ask, task, attempt, kind CHECK(once|task|replacement), tool, scope_key, input_key, consumed_at, created_at)
grants(id PK, agent_type, tool, scope_key, ask, created_by, created_at, revoked_at, revoked_by)
escalations(id PK, task, trigger JSON, rung, state CHECK(open|resolved), resolution JSON, created_at, resolved_at)
attachments(id PK TEXT, session_id, cwd, project, account, kind CHECK(chat|issue), issue, protocol INT, peer_uid, peer_pid,
            attached_at, last_poll_at, detached_at, expired_at)
parcels(id PK, sender, recipient, note, created_at, imported_at)
parcel_items(id PK, parcel, kind CHECK(text|link|file|git), value, path, bytes)
issues(id PK, account, kind, root, standalone_key, title, state CHECK(open|resolved), created_at, updated_at, resolved_at,
       UNIQUE(account, root), UNIQUE(account, standalone_key))                       -- §9: one issue per top-level pipeline or item
issue_events(id PK, issue, at, kind, text)
issue_chats(id PK, issue, pid, session_id, socket_path, log_path, started_at, closed_at)
artifacts(id PK, task, name, path, kind, bytes, sha256, created_at)
manifests(id PK, task, attempt, session, groups JSON, delivered_at)
endpoint_state(endpoint PK, state CHECK(up|down|config_error), reason, message, since, updated_at)
observations(id PK, endpoint, at, kind, body JSON)
model_stats(model PK, load_ms_ewma, decode_tok_s, prefill_tok_s, updated_at)
swaps(id PK, endpoint, gpu, model_left, model_loaded, started_at, ended_at, held JSON, waiting JSON)
usage(account, model, span_s, window_start, input, output, cache_read, cache_write, weighted, PRIMARY KEY(account, model, span_s, window_start))
```

Indexes: `tasks(root)`, `tasks(state)`, `task_deps(dep)`, `attempts(task)`, `sessions(attempt)`, `tool_calls(attempt)`, `task_events(task)`, `asks(state, routed_to)`, `attachments(account, project, last_poll_at)`, `issues(account, state)`, `observations(endpoint, at)`.

```ts
export class Store {
  static open(path: string | ':memory:', clock?: Clock): Store;   // runs migrations; WAL for a file db
  tx<T>(fn: () => T): T;                                          // BEGIN IMMEDIATE ... COMMIT, rollback on throw, nestable as a no-op
  close(): void;
  tasks: TaskRepo; pipelines: PipelineRepo; attempts: AttemptRepo; asks: AskRepo; questions: QuestionRepo;
  grants: GrantRepo; escalations: EscalationRepo; attachments: AttachmentRepo; issues: IssueRepo;
  endpoints: EndpointRepo; parcels: ParcelRepo; usage: UsageRepo;
}
export interface TaskRow { id: TaskId; project: ProjectKey | null; template: string; node: string; fn: Fn | null; root: TaskId;
  parent: TaskId | null; seq: number; performer: Performer | null; agent_type: string | null; model: string | null;
  judge: 'project' | 'general' | null; state: TaskState; state_reason: string | null; trigger: unknown; attempt: number;
  failed_attempts: number; max_attempts: number; priority: number; worktree: string | null; branch: string | null;
  in_artifacts: string[]; out_artifacts: string[]; budget_active_ms: number; created_by: string; handoff: unknown;
  notes: unknown; carry_snapshot: boolean; rollback_to: string | null; created_at: number; updated_at: number }
export interface TaskRepo {
  insert(t: NewTask, deps?: TaskId[]): TaskId;
  get(id: TaskId): TaskRow | undefined;
  setState(id: TaskId, to: TaskState, reason?: string): void;          // writes task_events; refuses an illegal transition (4b's table)
  update(id: TaskId, patch: Partial<TaskRow>): void;
  deps(id: TaskId): TaskId[]; dependents(id: TaskId): TaskId[];
  addDeps(id: TaskId, deps: TaskId[]): void;                            // refuses a cycle
  byRoot(root: TaskId): TaskRow[];                                      // ordered by seq
  readyCandidates(): TaskRow[];                                         // queued with every dep done, and their pipeline not waiting_reapproval
  ready(): TaskRow[];                                                   // state ready, ordered priority DESC, created_at ASC (§5 "priority then age")
  children(root: TaskId): TaskId[];                                     // child pipeline roots whose parent task is in this pipeline
  events(id: TaskId): { at: number; from: TaskState | null; to: TaskState; reason: string | null }[];
  changesSince(account: AccountName, since: number): { task: TaskId; to: TaskState; at: number }[];  // for digests (step 4)
}
export interface AttachmentRepo {
  attach(a: NewAttachment): string;  detach(id: string): void;  touch(id: string, at: number): void;
  get(id: string): AttachmentRow | undefined;
  expire(now: number, maxSilenceMs: number): string[];                 // ids newly expired
  newestLive(account: AccountName, project?: ProjectKey): AttachmentRow | undefined;  // §2 digest routing
}
export interface AskRepo { create(a: NewAsk): number; get(id: number): AskRow | undefined; pending(routedTo?: AccountName): AskRow[];
  answer(id: number, r: { state: 'approved' | 'denied'; scope?: 'once'|'task'|'type'; by: AccountName; deny_reason?: string }): void;
  withdraw(id: number): void; agedWithoutIssue(now: number, afterMs: number): AskRow[]; markIssueRaised(id: number, at: number): void }
export interface GrantRepo { add(g: { agent_type: string; tool: string; scope_key: string; ask?: number; by: AccountName }): number;
  active(agent_type: string): GrantRow[]; revoke(id: number, by: AccountName): void }
export interface IssueRepo { raise(i: { account: AccountName; kind: string; root?: TaskId; standalone_key?: string; title: string; text: string }): number; // upsert by (account, root|key), appends issue_events
  open(account?: AccountName): IssueRow[]; resolve(id: number): void }
export interface EndpointRepo { setState(e: string, s: 'up'|'down'|'config_error', reason?: string, message?: string): boolean /* changed */;
  state(e: string): EndpointStateRow | undefined; observe(e: string, kind: string, body: unknown): void;
  swapStart(r: { endpoint: string; gpu: string; model_left: string | null; model_loaded: string; at: number }): number;
  swapEnd(id: number, at: number): void; openSwaps(e: string): SwapRow[]; setModelStats(model: string, s: Partial<ModelStats>): void }
```

`PipelineRepo` (create, get, bumpRound, setLastGate, close, setWaitingReapproval), `AttemptRepo` (start, end, addSession, recordToolCall, failedCount), `QuestionRepo`, `EscalationRepo`, `ParcelRepo`, `UsageRepo` follow the same pattern; the test-writer for 3b writes their tests from the columns above.

### 2.4 Templates, state machine and routing (`templates/*`; DESIGN §4)

Template file schema (G4, proposed; DESIGN §4's sketch is "shape only"):

```ts
export interface TemplateDef { name: string; input: string /* artifact name */; workspace: 'git';
  parent?: { template: string; spawn_node: string };      // implicit parent for a direct assignment (G5)
  rounds?: Partial<Record<RoundName, number>>;            // overrides policy.json defaults
  nodes: NodeDef[] }
export interface NodeDef { id: string; function: Fn; by?: string /* agent type | 'judge' | 'script:<n>' | 'user' | 'external:<n>' */;
  in?: string[]; out?: string[]; commit?: true; send_back?: string[]; rounds?: RoundName; returns_to?: string;
  on_conflict?: string; spawn?: { template: string; over: string /* a list artifact, e.g. 'cards[]' */ };
  join?: string /* the spawn node id */; approval?: 'merge' /* G15 */ }
```

Traversal (G4), lazy: a node instance is created only when its predecessor completes (a produce or act `done`, a check's accept), as a `queued` task whose dep is that predecessor, so nothing downstream exists while earlier work is open. The forward walk takes the next node in list order, skipping `revise` nodes, which are entered only by a send-back; after a revise node completes, the next is its `returns_to`. A send-back from check C creates the target T alone, `queued` with its dep on C (§4 States "a new queued node whose deps point at the check"); when T completes, the walk resumes from T's position (so a send-back to `facts` runs facts, then tests, then judge-tests again). Each new instance gets the next `seq` in the pipeline, and a node's `in` artifacts resolve to the latest completed instance that declared them. The pipeline root (G5) is a container task (`node '@root'`, `fn null`, `performer null`) holding the root fields; its state is `running` while the pipeline is open and `done` / `cancelled` / `failed` when it closes; a child pipeline's first node depends on the roots of the pipelines its item depends on.

```ts
export interface Ports {                                   // effects; fakes in step 1, real in steps 2 and 3
  commitGate(task: TaskRow): Promise<{ commit: string }>;               // §4 Commits: at a gate's accept
  snapshotAndReset(root: TaskId, to: 'last_gate' | string): Promise<void>; // §4 Revisions, rollback_to
  ownsRef(root: TaskId, ref: string): boolean;                           // rollback_to must belong to the pipeline
  raiseIssue(i: { account: AccountName; kind: string; root?: TaskId; title: string; text: string }): void;
  pollExternal(task: TaskRow): void;                                     // check by external:<name>; answers with an 'external' event
  stopTask(task: TaskRow, why: 'cancel' | 'superseded'): void;           // a running task cancelled
  chooseType(candidates: string[], task: TaskRow): Promise<string>;      // Haiku in step 3; first candidate in fakes
  deliverAnswer(task: TaskRow, answer: unknown): void;                   // needs-input → running
}
export type EngineEvent =
  | { kind: 'started'; task: TaskId; attempt: number }                                   // assigned → running
  | { kind: 'handoff'; task: TaskId; outcome: Outcome; review?: 'accept' | 'changes'; summary: string; citations: CitationGroup[] }
  | { kind: 'verdict'; task: TaskId; decision: Decision; target?: string; notes: string; revised?: CitationGroup[];
      carry_snapshot?: boolean; rollback_to?: string; user_only?: boolean; citations: CitationGroup[] }
  | { kind: 'escalate'; task: TaskId; to?: 'fable' | 'user'; reason: string; citations: CitationGroup[] }   // fleet_escalate
  | { kind: 'question'; task: TaskId; question: string; citations: CitationGroup[] }                        // fleet_ask
  | { kind: 'answer'; question: number; answer: unknown; by: Rung }
  | { kind: 'parked'; task: TaskId; ask: number } | { kind: 'unparked'; task: TaskId; ask: number }
  | { kind: 'attempt-failed'; task: TaskId; failure: AttemptFailure; handoff?: unknown }
  | { kind: 'outage'; task: TaskId }                                                     // no attempt used (§4 Escalation)
  | { kind: 'script'; task: TaskId; ok: boolean; report?: string; conflict?: { groups: CitationGroup[] } }
  | { kind: 'user-check'; task: TaskId; decision: 'accept' | 'send-back'; notes?: string; by: AccountName }
  | { kind: 'external'; task: TaskId; status: 'success' | 'failure' }
  | { kind: 'delta'; root: TaskId; delta: CardDelta }
  | { kind: 'cancel'; task: TaskId } | { kind: 'retry'; task: TaskId };
export interface CardDelta { kept: TaskId[]; revised: { root: TaskId; card: CitationGroup[] }[]; cancelled: TaskId[]; added: CitationGroup[][] }
export interface AssignRequest { account: AccountName; project: ProjectKey | null; template?: string; task?: string /* agent type */;
  input: unknown; deps?: TaskId[]; priority?: number; judge?: 'project' | 'general'; max_attempts?: number;
  rounds?: Partial<Record<RoundName, number>>; active_ms?: number; created_by: string }   // §10 fleet_assign
export class TemplateEngine {
  constructor(deps: { store: Store; config: () => FleetConfig; ports: Ports; clock: Clock; steering: (account: AccountName) => boolean });
  assign(req: AssignRequest): TaskId;            // returns the root task id
  handle(ev: EngineEvent): Promise<void>;        // one transaction per event; effects issued after commit
  promote(): TaskId[];                           // queued → ready / dep-failed; returns tasks newly ready
  claim(task: TaskId): { attempt: number; replacement: boolean };
                                                 // ready → assigned (the scheduler's call; step 2's scheduler, tests' drain helper).
                                                 // A task requeued by an outage or a restart keeps its attempt n and gets
                                                 // replacement: true (a new session, and for a local worker a new ESA job,
                                                 // under the same attempts row, §6 Replacement); a retry after a failed
                                                 // attempt gets n+1 and replacement: false (G29).
}
```

Plans and effects (4c, the seam 4d builds on; `templates/plan.ts`). A decider returns a `Plan`, a list of `Op`s: store changes (`state`, `escalate`, `advance`, `append` with optional task fields such as `notes` (conflict groups ride there), `carry_snapshot`, `rollback_to`, `spawn`, `close`, `set-last-gate`) and effect ops (`raise-issue`, `poll-external`, `stop`, `write-artifact`, `commit-gate`). `engine.ts` applies a plan's ops in order in one `store.tx`, capturing each effect op with its task row, and issues the effects after the commit in order. An async effect may return a follow-up plan, which is applied in a transaction of its own when the effect resolves: `commit-gate` resolves to `[set-last-gate, ...then]`, so a step that depends on the result (the walk past a gate) is in `then` and does not happen before it; a failed effect is logged and runs no follow-up; `advance` is a no-op unless its task is done, its pipeline open and not yet walked, so a follow-up landing late (after a cancel) changes nothing. `assign` and `promote` are synchronous and refuse async effects. A decision that needs an async answer first (steering's `chooseType`) awaits it before the transaction and passes it in as a fact. `engine.execute(plan)` applies a plan directly. `NodeCtx.node` is absent for a task with no template node (the ladder's `@escalation` / `@question`, G19). 4c's plain deciders are `plain.ts`; anything they do not route throws `NotRoutedYet`.

4d's additions to the seam (pinned in the header of `test/templates/routing.test.ts`): `EngineDeps.onAttemptEnded?: (attempt: number) => void`, called with the `attempts` row id after the commit wherever the engine ends an attempt row (the daemon wires it to `PolicyGate.attemptEnded`, which drops that attempt's deny streak); a failed async effect is no longer only logged: it escalates at fleetd, carried by an `@escalation` judge node whose accept re-issues the effect, the waiting step following when it resolves; the verdict event's `notes` may be G21's `{ kind: 'clarification' | 'scope-change', text }`; `CardDelta.added` items are `{ card, deps?: TaskId[] /* existing card roots */, after?: number[] /* earlier added items */ }`, and `carry_snapshot` comes from the reviser's verdict, never the delta; `AgentType.local_equivalent` may be a list (G25). Pure helpers: `routing.ts` `steeringCandidates`, `roundsExhaustedRung`; `ladder.ts` `entryRung`, `nextRung`, `userRungAccount`; `delta.ts` `deltaRefusal`. The tests' harness (`test/templates/harness-4d.ts`) wraps `claim` to write `attempts` rows as step 2's runner will, so drain's runs write them too.

Routing rules (`routing.ts`, `ladder.ts`, `delta.ts`) are pure functions over `(task, pipeline, template, event, policy)` returning a plan of store changes and effects; `engine.ts` applies the plan in one `store.tx` and then issues the effects. Tests drive `TemplateEngine` through `assign`, `promote`, `claim` and `handle` with `FakePorts`; `helpers/drain.ts` claims every ready task and answers it from a per-node script (e.g. `{ 'judge-tests': [{ decision: 'send-back', target: 'facts' }, { decision: 'accept' }] }`).

### 2.5 Policy evaluator and gate (`policy/*`; DESIGN §6, §4a, §4 Bootstrap "Executable config")

```ts
export interface ToolCall { tool: string; input: Record<string, unknown> }
export interface CallContext {
  backend: Backend; type: AgentType; readOnly: boolean;                 // G11: every claude type in v1
  task: { id: TaskId; worktree: string; exchangeDir: string; artifactDir: string; namedPaths: string[] /* G16 */ };
  diagnosticsPrefixes: string[];                                        // the global set (§6), only if type.diagnostics
  executableConfig: string[];                                           // policy.json (§4 Bootstrap)
  stopping: boolean;                                                    // loop trigger hit: only fleet_handoff allowed (§4 Loop detection)
  realpath: (p: string) => string;                                      // injectable; default resolves the nearest existing ancestor
  home: string;                                                         // the sandbox's $HOME: home_binds paths resolve against it.
                                                                        // realpath runs on the host, so binds are assumed to mount
                                                                        // at the same path inside the sandbox (open until X7)
}
export type Verdict =
  | { v: 'allow' }
  | { v: 'deny'; reason: string }
  | { v: 'needs-human'; reason: string; scopeKey: string; inputKey: string };
export interface Approvals { granted(type: string, tool: string, scopeKey: string): boolean;     // type grants + task-scope approvals
  takeReplacement(taskId: TaskId, tool: string, inputKey: string): boolean }                      // one-shot (§6 Replacement)
export function classify(call: ToolCall, backend: Backend): Classified;   // file-read | file-write | bash | mcp | fleet | ask | other, with paths
export function splitBash(cmd: string): { segments: string[][] } | { unparsable: string };       // argv per segment (G13)
export function evaluate(call: ToolCall, ctx: CallContext, approvals: Approvals): Verdict;        // pure
export function scopeKeyOf(call: ToolCall, cls: Classified): string;     // G14
export function inputKeyOf(call: ToolCall): string;                      // canonical JSON, keys sorted, strings trimmed (G14)

export class PolicyGate {                                                // stateful layer (5c)
  constructor(deps: { store: Store; config: () => FleetConfig; clock: Clock; engine: Pick<TemplateEngine, 'handle'>;
    citations: CitationValidator });
  check(attempt: AttemptRef, call: ToolCall, opts: { signal: AbortSignal }): Promise<{ allow: true } | { allow: false; reason: string }>;
  recordResult(attempt: AttemptRef, r: { tool: string; isError: boolean; denied: boolean }): void;  // error streak (§6, loops.json)
  approve(ask: number, scope: 'once' | 'task' | 'type', by: AccountName): void;
  deny(ask: number, reason: string, by: AccountName): void;
  sweep(now: number): void;                                              // aged asks → issue (§6 Who answers)
}
export interface AttemptRef { task: TaskId; attempt: number; ctx: CallContext }
```

`check` is the one function both backends call: ESA's `onToolCall(job, { tool, input }, { signal })` and the wire hook's `hook_callback` (step 2). A `needs-human` verdict creates the ask, emits `parked` to the engine, and returns a promise that settles on `approve`, `deny`, or the signal (which withdraws the ask and emits `unparked`).

```ts
export interface TreeView { rev: string; lineCount(path: string): number | null /* null: absent or not text */; blob(path: string): string | null;
  blobAt(rev: string, path: string): string | null }   // blob of path in the tree at rev; null for a path not in that tree (absolute paths included) or an unknown rev
export interface CitationValidator {
  validate(groups: CitationGroup[], ctx: { tree: TreeView; artifactDir: string; headerWords: number;
      required: boolean /* G26: the node's tool must cite; [] is refused when true, { ok: true, pinned: [] } when false */ }):
    { ok: true; pinned: CitationGroup[] } | { ok: false; reason: string };   // §4a Out
  manifest(groups: CitationGroup[], current: TreeView): string;              // §4a In: no content, "changed since cited"
}                                                                            // changed: current.blob(p) !== current.blobAt(c.rev, p), "gone" only when blobAt is non-null; artifact-dir citations never marked
export function createCitationValidator(): CitationValidator;
```

### 2.6 Socket protocol (`socket/*`; DESIGN §11 channel 1, §2b Service)

HTTP/1.1 over the Unix socket, one `POST /v1/<call>` per call, JSON body and JSON response (G7). The mod uses `$.http.fetch({ socketPath })`, which is non-streaming with a 30 s limit, so every handler answers at once.

```ts
export const PROTOCOL = 1; export const MIN_CLIENT_PROTOCOL = 1;
export type Ok<T> = { ok: true; data: T };
export type Err = { ok: false; error: { code: ErrCode; message: string; server_protocol?: number } };
export type ErrCode = 'protocol' /*426*/ | 'reattach' /*410*/ | 'forbidden_peer' /*403*/ | 'bad_request' /*400*/
  | 'not_found' /*404*/ | 'conflict' /*409*/ | 'not_implemented' /*501*/ | 'internal' /*500*/;
export interface AttachReq { session_id: string; cwd: string; account: AccountName; kind: 'chat' | `issue:${string}`; protocol: number }
export interface AttachRes { attachment: string; project: ProjectKey | null; protocol: number; poll_interval_ms: number }
export interface Envelope { attachment: string }                         // every call but attach carries it (G7)
export interface PeerCred { pid: number; uid: number; gid: number }
export type Handler<Req, Res> = (req: Req, ctx: { peer: PeerCred; attachment?: AttachmentRow; actingAccount?: AccountName }) => Promise<Res> | Res;
export interface CallSpec<Req, Res> { name: string; schema: ZodType<Req>; acting: boolean /* §2b allowlisted */; handler: Handler<Req, Res> }
export const ACTING_CALLS = ['approve', 'deny', 'grants', 'revoke', 'token'] as const;  // §2b; key status: G10
export function authorizePeer(peer: PeerCred, accounts: Iterable<ResolvedAccount>, fleetUid: number, dev: boolean):
  { ok: true; account: AccountName } | { ok: false; reason: 'fleet-uid' | 'not-an-account' };
```

Peer credentials are read once per connection (`server.on('connection')`), from the accepted socket's fd through the addon, and stored on the socket; handlers read `req.socket`. `SO_PEERCRED` reports the peer's credentials as of `connect()`, so once per connection is exact, keep-alive included.

Call table for step 1 (G7): implemented: `attach`, `detach`, `poll_wakes` (returns `{ wakes: [] }` and is the liveness signal), `status`, `endpoints`, `create_task`, `cancel`, `retry`, `answer`, `approve`, `deny`, `grants`, `revoke`. Registered but `not_implemented` until their step: `result`, `guide`, `gc`, `pause`, `resume`, `stop`, `token`, `unseen`, `parcel_send`, `parcel_list`, `parcel_read`, `parcel_import`.

### 2.7 Router monitor (`router/*`; DESIGN §5, §8, R9)

```ts
export function buildEsaConfig(cfg: FleetConfig, paths: Paths): Config;   // via ESA loadConfig({ userFile: <absent>, overrides })
export function makeEngine(cfg: FleetConfig, paths: Paths): Engine;        // new Engine({ config, project_config: false, requester: 'fleetd' })
export type RouterReads = Pick<RouterClient, 'status' | 'serverStatus' | 'models'>;
export interface ModelView { id: string; n_ctx: number | null; vision: boolean; state: 'ready' | 'loading' | 'unloaded' | 'unknown';
  resident: boolean; gpus: number[]; inflight: number; slots: number | null; queued: number; leases: LeaseSummary[];
  maxParallel: number | null; limitError?: string; decodeTokS?: number | null; prefillTokS?: number | null }
export type EndpointHealth = { state: 'up' } | { state: 'down'; reason: 'unreachable' | 'bad_response'; message: string }
  | { state: 'config_error'; reason: 'auth' | 'key_missing' | 'key_mode'; message: string };
export interface EndpointView { endpoint: 'llama-router'; health: EndpointHealth; since: number; gpus: Record<string, string>;
  models: Record<string, ModelView>; observedAt: number }
export class RouterMonitor extends EventEmitter<{ change: [EndpointView]; health: [EndpointHealth]; swap: [SwapRow] }> {
  constructor(deps: { reads: RouterReads; keyFile: string; config: () => FleetConfig; store: Store; clock: Clock });
  start(): void; stop(): void;
  refresh(): Promise<EndpointView>;    // also called before every launch decision (§5 /router)
  view(): EndpointView;
}
export function maxParallel(model: string, slots: number | null, cfg?: LocalModelConfig): { value: number } | { error: string };   // §5 Per-model limits, G24
```

## 3. Items

Each item lists its files, what it depends on, its fixtures, the test cases (the test-writer turns each bullet into one or more `it`s; section numbers are DESIGN.md's), and who does it (§5).

### Item 1: package and daemon

**1a. Scaffold.** Files: `package.json`, `tsconfig.json`, `.npmrc`, `src/domain.ts`, `src/util/clock.ts`, `src/util/log.ts`, `src/util/atomic-write.ts`, `test/helpers/{tmp,clock}.ts`, a smoke test. Deletes the spike `fleetd.js`, `fleet-tail.js`. Depends on nothing. Run `npm run esa:build` then `npm install` outside any sandbox (needs the network for zod/tsx/typescript; a local model job has none).
Tests: `import { Engine, RouterClient, loadConfig } from 'external-subagents/core'` resolves and `Engine` is a class; `tsc -p .` passes on the scaffold; `atomicWrite(path, data, 0o600)` leaves mode 0600 even under umask 0 and 077, replaces an existing file by rename, and leaves no temp file after a failed write; `FakeClock` fires timers in order on `advance`.

**1b. Daemon entry, paths, daemon lock.** Files: `src/main.ts`, `src/daemon/{args,paths,lock,lifecycle}.ts`, `test/daemon/*.test.ts`. Depends on 1a; lifecycle wiring of later items is added by each item behind a `Lifecycle` registry (`register({ start, stop })`), so 1b does not wait for them.
Tests:
- args: defaults resolve under the user's home; `--state-dir X` moves db, daemon lock, ESA state and (with no `--socket`) the socket under X; `--socket` wins; unknown flag exits 2 with usage (§8 "`--state-dir` so it never shares the production store").
- paths: every derived path from §1 above, pure.
- lock: first `acquireDaemonLock` succeeds; a second process (spawned `node --import tsx` child) on the same path gets "already running" and exit 75; after the first process is `SIGKILL`ed, a new one acquires; **a grandchild that outlives a killed holder does not keep the lock** (the holder spawns `sleep 30` detached, is killed, a new start succeeds), which tests `O_CLOEXEC`; the lock survives the `flock(1)` child's exit (hold, then probe from another process: still held).
- lifecycle: with a live daemon on a socket path, a second start exits 75 and the first's socket still exists and answers (lock before unlink); a stale socket file with no daemon is replaced; socket dir 0750, socket 0660 after listen (§2b Service); `SIGTERM` removes the socket and exits 0; `ESA_ROUTER_API_KEY` set in the parent environment is absent from `process.env` after startup.

### Item 2: config

**2a. Types and schemas.** Files: `src/config/{types,schemas}.ts`, `test/config/schemas.test.ts`, `test/fixtures/config/basic/**` (a complete valid tree: two accounts `owner` and `second`, `endpoints.json` with `llama-router` and `anthropic`, agent types `fact-gatherer` (Anthropic, model opus), `test-writer` (profile `flash`), `implementer`, `reviewer` (with `bash_prefixes`), `fixer`, `judge`, `fable`, `haiku`, `loops.json`, `policy.json` with every field, `esa-profiles.json`, `projects/local/afward/scratch.json` and its merge file, `templates/` from item 4a's fixtures, `skills/review.md`). Depends on 1a.
Tests, one `describe` per file kind, each with a valid sample and its rejections:
- accounts: required fields; `wait_class` enum; `names` non-empty strings; `unix_user` optional; unknown key rejected (strict objects, so a typo is an error, G3) (§12).
- endpoints: `backend` must be `esa` for llama-router and `claude` for anthropic; `max_parallel` a positive integer when present; `vision.min_px` positive; `token_weight` positive (§12).
- agents: exactly one of `model` / `profile` (backend derived); `network: true` rejected with the reason "networked types wait on D-P1" (§6, §12, §15 D-P1); `bash_prefixes` non-empty strings; `mcp` entries match `server:tool`; `home_binds[].path` relative to home or `~/...`; `scope` enum.
- policy: every field of §12's list present after defaults; `executable_config` loaded as given (BUILD-PLAN item 2); defaults match §4 Escalation and §12 (max_attempts 2, rounds 3/3/2, active 45 min, citation_header_words 40, swap_quantum 10 min, yield_min_hold 120 s, urgent 5 min, patient 30 min).
- loops: §4 Loop detection starting values as defaults.
- merge: `land` enum, `approval` enum; `build` required when `land: build`.
- esa-profiles: ESA's profile shape; `sampling` may not set `model`, `messages` or `stream` (same rule as ESA's `validateProfiles`).

**2b. Loader, cross-references, users, watcher.** Files: `src/config/{load,refs,users,watch}.ts`, `test/config/{load,refs,users,watch}.test.ts`. Depends on 2a; 4a provides `validateTemplate` (load.ts calls it; until 4a lands, 2b's tests use a stub that accepts every template, and the template cases live in 4a).
Tests:
- load: the basic tree loads with `errors: []`; each file kind is read from its place (`accounts/*.json`, `agents/*.json`, `templates/*.json`, `projects/<source>/<org>/<repo>.json` three levels deep, merge file per G18, `skills/*.md` names only); a JSON parse error, a schema error, an unreadable file each become one `ConfigError` with the file path and the others still load; a file stem that is not a valid name is an error.
- refs: an agent's `profile` missing from `esa-profiles.json` → `ref` error and the type is absent; `local_equivalent` naming a missing or non-local type → error; a template's `by` naming a missing agent type → error and the template is absent; a project's `account` missing → error; more than one account with `engineer` → error; two accounts sharing a name in `names` → error (§3 Accounts); a profile's model not in `endpoints.json` models is not an error at load (the monitor reports it, 7b).
- users: `unix_user` resolves through `UserResolver` to `uid`; an unknown user → `ref` error, the account still loads without `uid` (so it can make no acting call); an account whose uid equals `fleetUid` → `rejected` error unless `dev` (G9) (§2b Service: everything running as `fleet` is refused); `getentResolver()` parses `getent passwd <user>` and returns undefined on exit 2.
- watch: with `FakeClock`-driven debounce (`fs.watch` on each dir, debounce 200 ms): editing an agent file emits one `change` with the new config and the changed path; writing an invalid version keeps the last good entity and adds the error (G3); deleting a file removes the entity; a new template file appears; the snapshot is replaced as a whole (a reader holding the old snapshot sees no partial change); the router key and token files are not read by the loader (their contents never enter a `FleetConfig`).

### Item 3: store

**3a. Schema and migrations.** Files: `src/store/{schema.sql,migrate}.ts`, `test/store/schema.test.ts`. Depends on 1a. The DDL is §2.3 above, verbatim.
Tests: a fresh `:memory:` db migrates to `user_version` 1 with every table and index of §2.3; migrating twice is a no-op; a file db opens in WAL mode; `CHECK` constraints reject an unknown task state, ask state, attachment kind; `foreign_keys` is on and a task with a missing root is refused at commit (`tasks.root` and `pipelines.root` are `DEFERRABLE INITIALLY DEFERRED`, since a root container's `root` is its own id, set in the same transaction).

**3b. Repositories and queries.** Files: `src/store/*.ts` (repos), `test/store/*.test.ts`. Depends on 3a. Test the queries routing and the socket need, not CRUD per table:
- `tx` commits on return, rolls back on throw, and a nested `tx` joins the outer one.
- `tasks.readyCandidates()`: a queued task with all deps `done` is returned; one dep `running` → not; one dep `failed` → returned to the engine as a dep-failed candidate (4b decides); a pipeline with `waiting_reapproval` holds its queued tasks (G21).
- `tasks.ready()` orders by priority DESC then created_at ASC (§5 "within a model, priority then age").
- `tasks.setState` appends `task_events` with from/to/reason; `addDeps` refuses a cycle (DAG, §4 Record).
- `attempts.failedCount(task)` counts only failed attempts (§0 attempt, §3: parks and replacement sessions do not count); `addSession` keeps the ESA job id per session (a replacement after a restart is a new ESA job under the same attempt, §6 Replacement).
- `attachments.newestLive(account, project)` returns the newest non-expired, non-detached attachment of that account in that project, else (no project arg) the newest anywhere (§2 "A project's digests go to the newest live chat ..."); `expire(now, maxSilence)` returns exactly the ids whose `last_poll_at` is older and marks them.
- `asks.pending(routedTo)`, `asks.agedWithoutIssue(now, afterMs)`; `answer` twice → throws (an ask is answered once).
- `grants.active(type)` excludes revoked grants.
- `issues.raise` twice for the same `(account, root)` returns the same issue id and appends an `issue_events` row (§9 "one issue is one top-level pipeline"); a standalone key likewise.
- `endpoints.setState` returns `changed` only on a state or reason change; `swapStart` / `swapEnd` / `openSwaps`.
- `usage` upsert accumulates per `(account, model, span_s, window_start)`.

### Item 4: templates, state machine and routing rules

Fixture templates (`test/fixtures/templates/`, also copied into the basic config tree): `linear.json` (produce a → produce b → act c by `script:noop`); `checked.json` (produce draft → check `judge` `commit: true` `send_back: ["draft"]` `rounds: "test"`); `software-like.json` (the §4 software sketch node for node: facts, tests, judge-tests (gate, send_back tests|facts, rounds test), implement, review (send_back fix, rounds review), fix (revise, returns_to review), pre-judge (`script:test`, send_back fix, rounds review), judge-card (gate, send_back fix, rounds review), integrate (`script:integrate`, `on_conflict: "fix"`), with `parent: { template: "spec-like", spawn_node: "spawn-cards" }`); `spec-like.json` (draft → approve (user, send_back draft) → decompose (out `cards[]`) → check-cards (judge, send_back decompose) → spawn-cards (spawn software-like over `cards[]`) → join-cards (join spawn-cards) → land (act `script:land`) → spawn-qa (spawn qa-like over a one-item list) → join-qa → merge-approval (user, `approval: "merge"`) → merge (act `script:merge`)); `qa-like.json` (ci (check `external:ci`) → qa (produce, out `defects`)). Invalid fixtures for 4a under `fixtures/templates/invalid/`.

**4a. Template validation and registry.** Files: `src/templates/{validate,registry}.ts`, `test/templates/validate.test.ts`. Depends on 2a.
Tests (§4 Templates, G4): every fixture above validates; rejected with a named reason: duplicate node ids; unknown `function`; `send_back` target not a node of the template, or not earlier than the check; `send_back` on a non-check; `returns_to` missing on a revise node or naming a non-check; `rounds` not one of test/review/qa; `commit: true` on a node not performed by `judge` (a gate is a judge check, §0); `spawn` without `template`/`over`, or naming a template that does not exist (cross-template check runs in the registry after all files load); `join` naming a node that is not a spawn; a `by` that is not an agent type, `judge`, `script:<n>`, `user` or `external:<n>`; an `in` artifact no earlier node or the template input produces; `parent.spawn_node` not a spawn node of the parent template, or a spawn of a different template; `approval` on a node that is not a `user` check. Registry: `get(name)`, the definition stored on the pipeline at instantiation (`template_def`), so a later file edit does not change a running pipeline (§8 attempts carry "the template definitions in force").

**4b. State machine and DAG.** Files: `src/templates/states.ts`, `test/templates/states.test.ts`. Depends on 3b, 2a.
Tests (§4 States): the legal transition table (queued→ready|dep-failed|cancelled; ready→assigned|cancelled; assigned→running|queued (claim undone)|cancelled; running→done|failed|needs-input|needs-approval|escalated|cancelled|queued (outage, no attempt used); needs-input→running|cancelled; needs-approval→running|cancelled; escalated→cancelled|queued; dep-failed→queued|escalated|cancelled; failed→queued when under `max_attempts`); every other pair throws; terminal states accept nothing but are never changed (cancel of a done task is a no-op with a reason, not an error, so `/fleet cancel` on a finished pipeline answers cleanly); `promote()` moves queued tasks whose deps are all done to ready and those with a failed dep to dep-failed; a cancelled dep → dep-failed as well (G20); `claim` after `running → queued` by an outage returns the same attempt n with `replacement: true`, and the `attempts` row is not duplicated; `claim` after `failed → queued` returns n+1 with `replacement: false` (G29); a parked task has no timeout (advancing the clock a year changes nothing, §4 States, §6).

**4c. Template engine: instantiation, spawn, join, artifacts, user and external checks.** Files: `src/templates/{engine,ports}.ts`, `test/templates/engine.test.ts`, `test/helpers/{fake-ports,drain}.ts`. Depends on 4a, 4b, 3b.
Tests:
- `assign({ template })` creates the root container and the first node instance, both under the request's account and project; the returned id is the root (§10 fleet_assign); task defaults (`max_attempts`, rounds limits, `active_ms`, `priority`) come from `policy.json`, then the template's `rounds`, then the request (§4 Record "default from policy.json and can be set per assignment").
- `assign({ task: <agent type> })` creates one node performed by that type with the given deps (§4 Routing).
- `assign` of a `software-like` card creates the implicit `spec-like` parent with draft/approve/decompose/check-cards already `done` (`created_by: fleetd`), the card as its one-item `cards[]`, and the card pipeline as its spawn's only child (§4 Templates "implicit spec parent ... already approved", G5).
- linear walk: a → b → c in order, b created only when a is `done` (lazy, §2.4); each node's `in` artifacts resolve to the latest completed instance that declared them (§4 Templates "Nodes declare named artifacts"); c is an act by script: `FakePorts` sees no model effect.
- spawn: `cards[]` with deps (card 2 depends on card 1) creates two child pipelines; child 2's first node depends on child 1's root; children inherit the account (§3 Accounts) and get `parent` = the spawn task.
- join: waits until every child root is closed (`done`) or `cancelled`; a child whose task is `escalated` holds the join (§4 Templates join row); a cancelled child counts as closed.
- user check: entering it raises an issue at once through `ports.raiseIssue` for the pipeline's account (§4 States "A check by user raises an issue at once") and parks the task in `needs-approval`; a `user-check` accept moves on, a send-back appends the target per the traversal rule; the second person's spec approval goes to her account, not the owner's (§3 Accounts: "plain decisions about their own work").
- merge approval (`approval: "merge"`): with merge.json `approval: standing` the check accepts with no issue; with an ahead-of-time approval recorded for that spec it accepts on entry; otherwise it parks with an issue (§4 Merge, G15).
- external check: entering it calls `ports.pollExternal`; `external` success → accept; failure on a node that names `send_back` → its target appended as for any check, and on one that names none (as in `qa-like`) → the task `escalated` with a trigger, no QA instance created and nothing newly ready (G22; the ladder rung that takes it is 4d's); the node accrues no active time (no attempt).
- pipeline close: the integrate act's `script` ok closes the card pipeline (root `done`, §4 Integrate "A successful integrate ... closes the card pipeline"); the merge act's ok closes the spec pipeline; cancel of a root cancels every open task, calls `ports.stopTask` for running ones, and closes the pipeline `cancelled` (§4 Cleanup is step 2's runner; here only the state).

**4d. Routing rules, the ladder, steering, revisions and the delta.** **Note from 5c:** wherever 4d ends an attempt it also calls `PolicyGate.attemptEnded(attempt)` (prunes the error streak), through the engine's deps or the daemon wiring. **Notes from 4c's review:** a failed effect (e.g. `commitGate`) is only logged today, leaving an open pipeline with no open task: 4d gives effects an on-failure plan (escalate at `fleetd`); a crash between a tx and its follow-up loses the follow-up, so step 2's outbox records a pending effect together with its `then` plan. **Notes from 4b's review:** 4b's `claim` treats a still-running attempts row as a replacement, so 4d must end the attempt row on every path that uses up an attempt, escalation included (test `escalated → queued` then claim); and `tasks.failed_attempts` duplicates `attempts.failedCount`: keep one source of truth. **Notes from 4c's test review:** `SpawnItem.deps` are indices into the same list, so a delta's added card that depends on an existing card pipeline needs another form (e.g. root ids); a user-rung `@question` node on the second person's pipeline goes to the engineer account (§3 Accounts), not the pipeline's account as 4c's user checks do; the implicit spec parent has no spec artifact, and a later revision needs one. For step 2: effects issued after commit need an outbox, so a crash between commit and effect cannot lose a `raiseIssue`, `pollExternal` or `writeArtifact`. **Rulings from 4d's test review (2026-10-20):** (1) a dep-failed task whose dep was cancelled (G20) is a trigger fleetd settles by rule: it is cancelled with its dep (a failed dep is not settled by rule: it escalates at fleetd, DESIGN §4 States "retry or escalate"), and a pipeline that leaves with no open node closes cancelled, so its join counts it closed (a delta cancelling a card, or `/fleet cancel`, takes its dependents with it). (2) On the integrate path (conflict, or a clean merge with red unit tests, which sends the report), fix → review → integrate skips pre-judge and judge-card; a second `changes` from review returns the card to the full walk fix → review → pre-judge → judge-card, since judge-card runs only once review ⇄ fix has converged and pre-judge is green. (3) A failed effect (commitGate, snapshotAndReset) escalates at fleetd with an `@escalation` node whose accept re-issues the effect, then the walk follows. (4) A delta is accepted only after a revision round's check-cards accepts, one per round; any other is refused. (5) `carry_snapshot` is the reviser's (`fleet_verdict`, §4 Revisions, §10), not the delta's. (6) The engine ends the attempt row wherever an attempt ends and calls `onAttemptEnded` (§2.4). Readings the tests pin beyond these are G35. Files: `src/templates/{routing,ladder,delta}.ts`, `test/templates/{routing,ladder,delta}.test.ts`, `test/templates/harness-4d.ts`. Depends on 4c.
Tests (§4 Routing, Outcomes and gates, Revisions, Integrate, Escalation):
- produce: `handoff done` → next node; `handoff gave-up` and each `attempt-failed` trigger (`gave-up`, `active-time`, `loop`, `died`, `no_result`, `session_cap`, `harness`) with `failed_attempts < max_attempts` → `failed` then `queued`, `attempt` incremented, the handoff kept for the retry; at `max_attempts` → `escalated` with trigger `attempts` (§4 Escalation "Attempt failures").
- direct escalations enter the ladder at once, no retry: `handoff blocked`, `fleet_escalate`, rounds exhausted, attempts exhausted (§4 Escalation "Direct escalations").
- `outage` → back to `queued` with `failed_attempts` unchanged (§5 Endpoint outage; X6 `router`/`auth` classes).
- check send-back (lazy, §2.4): judge-tests `send-back target: facts` creates one new facts instance, `queued` with its dep on judge-tests, and bumps `rounds.test`; no other node exists until it completes, then tests, then judge-tests follow; `target: tests` creates tests, then judge-tests follows; a target the template does not allow → the verdict is refused (the event returns an error the caller turns into a deny, §4a "denying a call that fails"); the 4th send-back with `rounds.test` 3 → escalate one rung above the gate's judge, i.e. to `fable` (§4 Escalation "Rounds exhausted at a gate escalates ... to Fable"); rounds exhausted at review (not a gate) → enters the ladder at `fleetd`.
- review ⇄ fix: reviewer `handoff done review: changes` creates fix (counts `rounds.review`), and fix's completion creates review (its `returns_to`); while fix runs, no pre-judge or judge-card instance exists; `review: accept` → pre-judge (§4 Outcomes); `review` missing on a review task's handoff → the handoff is refused (it is "required from a review task", §10).
- pre-judge red (`script ok: false`) → appends fix with the report, counts a review round, never reaches judge-card; green → judge-card (§4 Outcomes "A red pre-judge run never reaches the judge").
- gates: judge-tests and judge-card `accept` call `ports.commitGate` before the next node becomes ready, and store the commit as `last_gate_commit` on the root (§4 Commits); a non-gate check accept makes no commit; judge-card `send-back` appends fix and restarts review ⇄ fix under `rounds.review`.
- integrate conflict (`script ok: false, conflict`) → appends fix carrying the conflict groups on the losing card, then review, then integrate, skipping pre-judge and judge-card; review asking for changes twice on that path sends the work to judge-card; each fix counts a review round (§4 Integrate).
- `rollback_to`: a ref `ports.ownsRef` accepts → `ports.snapshotAndReset(root, ref)` before the retry; one it rejects → the verdict is refused (§4 Commits "fleetd checks belongs to the pipeline").
- ladder for escalations (§4 Escalation): fleetd rules first (a retry, a send-back or a steer when the trigger allows one), else a `judge` rung (G19: an escalation node performed by `judge`); judge `verdict escalate` → `fable` rung; judge with `user_only` → skips Fable to `user`; Fable escalate → `user`, which raises an issue; resolution by new nodes ends the escalated task `cancelled` (superseded), a retry returns it to `queued` (§4 States escalated).
- ladder for questions: `question` → task `needs-input`, a question record, a `judge` rung (questions skip the fleetd rung, §4 Routing "never classifies a question"); judge `answer` → `ports.deliverAnswer`, task `running`; judge `escalate to fable` → Fable rung; → user raises an issue; on the second person's pipeline a question that reaches the user rung goes to the engineer account (§3 Accounts, §4 Escalation).
- steering: with `steering(account)` true, a new start of an Anthropic type with a `local_equivalent` runs as that type, recorded on the task; with two or more candidates `ports.chooseType` is asked (G25); with steering false nothing changes; a task already running is not touched (§5 lever 3, §4 Routing).
- revisions (§4 Revisions): `verdict spec-revision` with a clarification (G21: `notes.kind: clarification`) records it on the spec root for the merge report and changes nothing else; a scope change pauses the spec's unintegrated card pipelines (`waiting_reapproval`), parks the spec's re-approval user check; after re-approval, decompose and check-cards run again with the revised spec; a revised card restarts its pipeline from tests with its rounds reset, after `ports.snapshotAndReset(root, 'last_gate')`, and `carry_snapshot` is kept on the new implement node.
- delta (`delta` event, §4 Revisions): `kept` untouched; `revised` → the restart above; `cancelled` → those unintegrated card pipelines cancelled; `added` → new child pipelines spawned under the same spec with deps; integrated pipelines are never cancelled by a delta (refused with a reason).
- QA (`qa-like` defects through the spec): `rounds.qa` counts each QA re-entry; the third QA round with limit 2 escalates (§4 Escalation defaults).

### Item 5: policy evaluator

Fixtures: `test/fixtures/policy/` with a worktree tree (`src/a.ts`, `.gitignore`, `sub/.gitignore`, `.git` file, `.github/workflows/ci.yml`, `CLAUDE.md`, `node_modules/x`), a symlink pointing outside the worktree, an exchange dir and an artifact dir; agent types `implementer` (no `bash_prefixes`), `reviewer` (`bash_prefixes: ["npm test", "node --test"]`), `judge` (Anthropic, read-only), `diag` (`diagnostics: true`).

**5a. Pure evaluator.** Files: `src/policy/{classify,paths,bash,evaluate,keys}.ts`, `test/policy/{classify,paths,bash,evaluate,keys}.test.ts`. Depends on 2a (types only).
Tests:
- classify: Claude names (`Read` `file_path`, `Write`/`Edit`/`MultiEdit` `file_path`, `NotebookEdit` `notebook_path`, `Glob`/`Grep` `path` defaulting to the worktree, `Bash` `command`, `mcp__<server>__<tool>`) and pi names (`read`/`write`/`edit`/`grep`/`find`/`ls` `path`, `bash` `command`, `ask_parent`, `fleet_handoff`, `fleet_escalate`); relative paths resolve against the worktree; an unknown tool, or one not in the type's `tools`, → deny "not among this type's tools" (§6 "Every agent gets only the tools ... its type declares", §1).
- paths (§6 Policy per agent type): file reads inside the worktree, the exchange dir or the artifact dir → allow; writes inside the worktree or the artifact dir (G17) → allow; a write to the exchange dir → deny (mounted read-only, §4a); a path outside → deny with a reason naming the path; a symlink inside the worktree pointing outside → resolved, deny; a new file in a new subdirectory → resolved through the nearest existing ancestor, allow; `..` escapes → deny; Glob/Grep/find patterns that are absolute or contain `..` are checked by their static prefix (G17).
- invariants: any write to `<worktree>/.git` or under it → deny; a write to any `.gitignore` at any depth → deny with the reason (§4 Commits and snapshots, §6); these hold for every type.
- executable config (§4 Bootstrap "Executable config"): a file-tool write to a path matching an `executable_config` entry at any depth (G16: `CLAUDE.md`, `.claude/`, `.github/workflows/`, `.npmrc`, ...) → `needs-human` unless the path is in `task.namedPaths`; a read of one → allow.
- bash segments (G13): `splitBash` splits on `;`, `&&`, `||`, `|`, `&`, newlines, and treats `(...)`, `$(...)`, backticks, `<(...)`, `>(...)` contents as further segments; quotes (single, double, `$'...'`), escapes and here-docs are respected; leading `VAR=x` assignments and `env`, `command`, `exec`, `nohup`, `time` wrappers are stripped to find the program; `sh -c` / `bash -c` / `eval` with a literal string are parsed recursively, with a non-literal argument → `unparsable`.
- Bash without `bash_prefixes` → allow (§6 Bash policy), except the git deny list: `git config`, `git commit`, `git update-ref`, `git branch -f|-D` (and `--force`, `--delete --force`), `git push`, `git remote` → deny with "fleetd commits; the git dir is read-only" in any segment, through `git -C <dir>`, `git -c k=v`, `/usr/bin/git`, `env GIT_DIR=... git`, inside `$(...)` and `sh -c`; the further ref-moving commands of G13 likewise; `git status|diff|log|show` → allow.
- Bash with `bash_prefixes` (the reviewer): every segment must start with a listed prefix (word-wise: `npm test -- --x` matches `npm test`, `npm testing` does not); `cd` always allowed; one unmatched segment → deny naming it; `unparsable` → deny; a diagnostics prefix (`rocm-smi`, `nvidia-smi`, `df`, `free`, `ps`, `uptime`) is allowed only for a type with `diagnostics: true` (§6).
- read-only types (judge, Fable, producers; G11): `Read`/`Grep`/`Glob` with the path checks; any write → deny; `Bash` → deny unless the call is a diagnostics prefix of a type that declares it; anything that would be `needs-human` → deny ("read-only types never ask", §6 Grey zone).
- MCP (G12): a `server:tool` not in `type.mcp` → deny; one in it → `needs-human` unless granted; a type's `grey` entries (G12) → `needs-human`; a file-tool write inside a writable `home_binds` path → `needs-human` (§1 "writes to a writable home bind").
- stopping: with `ctx.stopping` every call but `fleet_handoff` → deny "stop and hand off now" (§4 Loop detection "every further call of that attempt is denied").
- approvals: a `needs-human` verdict becomes allow when `approvals.granted(type, tool, scopeKey)` is true; `takeReplacement` matching `{ tool, inputKey }` allows once and a second identical call is asked again (§6 Replacement); `fleet_*`, `ask_parent` calls → allow here (citations are 5b's, wired in 5c).
- keys (G14): `inputKeyOf` is stable under key order and whitespace at string ends; `scopeKeyOf` for Bash is the first segment's program plus its first non-option word (`npm install`, `cargo build`, `git status`), for a file tool `<tool>:<matched executable-config entry or directory>`, for MCP `server:tool`.

**5b. Citations.** Files: `src/policy/citations.ts`, `test/policy/citations.test.ts`, `test/helpers/tree-view.ts` (an fs-backed `TreeView` over a temp dir with a fixed `rev`). Depends on 2a (`citation_header_words`). The git-backed `TreeView` over the snapshot tree is step 2.
Tests (§4a): a valid list pins `rev` on every citation; a header over the word cap → "header of group N has W words, the cap is 40"; an empty header → refused; a missing file → refused naming it; a range past the file's line count, a reversed range, a zero or negative line → refused; a citation of a file in the artifact dir (absolute path under it) is accepted and pinned; a path outside worktree and artifact dir → refused; an empty group list where the tool requires citations → refused (G26); audio `seconds` ranges must be ordered and non-negative, an image `region` must be four fractions in [0,1] with x0<x1, y0<y1 (media probing is later, G26); `manifest()` lists headers, then file name, ranges, note and line count per citation, never content, and marks "changed since cited" when the blob at the current tree differs from the blob at `rev`.

**5c. The gate: asks, held calls, approval scopes, grants, streak.** Files: `src/policy/gate.ts`, `test/policy/gate.test.ts`. Depends on 5a, 5b, 3b; uses `TemplateEngine.handle` through an interface (a fake records events, so 4c/4d need not land first).
Tests:
- allow and deny pass straight through, each recorded in `tool_calls` with its verdict and reason (§6 "One policy, one audit trail").
- `fleet_handoff`, `fleet_ask`/`ask_parent`, `fleet_verdict`, `fleet_answer`, `fleet_escalate` are validated with 5b; a failing group → deny with the validator's reason, the agent corrects it in its own turn (§4a Out); a passing one returns allow and the pinned groups are kept for the engine event.
- `needs-human`: creates one ask (`pending`), emits `parked` (the task goes `needs-approval`), and the promise stays pending with the clock advanced a year (no timeout, §6); `approve(once)` resolves allow and emits `unparked`; `deny(reason)` resolves deny with that reason and the task returns to `running` (the denial does not fail the task, §4 States); `approve(task)` → a second identical-prefix call in the same task is allowed without an ask, a call in another task is asked; `approve(type)` adds a grant: a call of that prefix in another task of the same type is allowed, in a task of another type is asked; after `revoke` it is asked again (§6 Approval scope).
- abort: the signal firing while pending withdraws the ask (`withdrawn`), emits `unparked`, and a later `approve` of it is refused (`conflict`) (R12).
- routing of asks: an ask on the second person's pipeline is `routed_to` the engineer account (the owner) (§3 Accounts, §6 Who answers); `approve` by an account other than `routed_to` → refused.
- aged asks: `sweep` raises, for each ask pending past `ask_issue_after_ms`, one event on the issue of its top-level pipeline for the `routed_to` account (one issue per pipeline, §9), and never again for that ask (§6, §9).
- error streak: `error_streak` (4) consecutive `isError` results (denies included) → the attempt's `stopping` set and an `attempt-failed` `loop` event emitted; a success in between resets the count (§6 last bullet of Policy per agent type, §4 Loop detection).
- replacement approval: an approval recorded for a parked attempt whose process died allows exactly one later call with the same `{ tool, inputKey }` in the replacement session (§6 Replacement).

### Item 6: socket API

**6a. Native addon and the step 0 check.** Files: `binding.gyp`, `native/fleet_native.c`, `src/socket/peer.ts` (loads `build/Release/fleet_native.node` through `createRequire`; exports `peerCred(socket): PeerCred` and `peerCredFd(fd): PeerCred`, the raw addon call), `test/socket/peer.test.ts`. Depends on 1a only. Details and the check in §6 below.
Tests: a self-connection over a Unix socket in a temp dir reports `uid = process.getuid()`, `gid = process.getgid()`, `pid` = the connecting child's pid (spawn a child client so the pid differs); a socket whose `_handle.fd` is missing throws a clear error instead of returning garbage; a non-socket fd (a file) throws `ENOTSOCK`; **second uid** (skipped with a reason unless `canMapSecondUid()`): a client run by `runAsSecondUid` reports a uid that is not `process.getuid()` and equals the outer uid computed from `/proc/<client pid>/uid_map`.

**6b. Server framework, protocol, attachments, peer allowlist.** Files: `src/socket/{server,protocol}.ts`, `src/socket/handlers/{attach,detach,poll}.ts`, `test/socket/{server,protocol,attach,allowlist}.test.ts`. Depends on 6a, 3b, 2b.
Tests:
- protocol: `POST /v1/<call>` with a JSON body; any other method or path → 404 JSON error; a malformed body → 400 `bad_request` with the schema's message; a body over 1 MiB → 413 (G7); unknown call → 404; a registered-but-later call → 501 `not_implemented` naming the step.
- attach (§11 channel 1, §2): returns an attachment id, the project the cwd maps to through `projects/*.json` checkouts (a subdirectory of a checkout maps to it; a cwd in no checkout → `null`), `protocol` and `poll_interval_ms`; `protocol` below `MIN_CLIENT_PROTOCOL` or above `PROTOCOL` → 426 `protocol` with `server_protocol`, and the message is one line the band can show; a re-attach with a new `session_id` (after `/clear`) creates a new attachment and the old one stays until it expires or detaches (§2 re-attach); `kind: issue:<id>` is stored as kind issue with the issue id.
- envelope: a call without `attachment`, or with an expired or detached one → 410 `reattach` (G7).
- liveness: `poll_wakes` updates `last_poll_at`; the sweeper (`FakeClock`) expires an attachment silent for `attachment_expiry_polls × poll_interval_ms` and then its calls get 410; `detach` ends it at once (§2 "An attachment is live while it polls").
- allowlist (§2b Service, D-P5), with `authorizePeer` unit-tested and the server tested with an injected `peerCred`: an acting call (`approve`, `deny`, `grants`, `revoke`, `token`) from a peer whose uid is an account's `unix_user` uid is accepted and acts for that account whatever the attachment's claimed account; from fleetd's own uid (the `fleet` uid in production) → 403 `forbidden_peer` with reason `fleet-uid`; from any other uid → 403 `not-an-account`; with `--dev` and the owner's uid equal to fleetd's uid → accepted (G9); a non-acting call (`attach`, `status`, `create_task`) from the fleet uid → accepted (issue chats run as `fleet` and use the `fleet_*` tools); an attach from an account's `unix_user` uid claiming another account → 403 (G9).
- allowlist end to end with real credentials (skipped unless `canMapSecondUid()`): the server runs in the test process; the config's owner account has `unix_user` resolving to the test's uid, and the `fleetUid` is set to the second uid's outer uid; a second-uid client's `approve` → 403 `fleet-uid`; the test's own `approve` → reaches the handler. This is "a `fleet`-uid peer is refused and an account's `unix_user` is accepted" with one login (BUILD-PLAN item 6).
- permissions: the socket dir is 0750 and the socket 0660 after `listen` (§2b), set by the server, not by umask.

**6c. Handlers.** Files: `src/socket/handlers/{status,endpoints,create-task,cancel,retry,answer,approve,deny,grants,revoke,later}.ts`, `test/socket/handlers.test.ts`. Depends on 6b, 4d, 5c, 7b (for `endpoints`; a fake `RouterMonitor` view until 7b lands).
Tests: `create_task { template | task, input, ... }` → `TemplateEngine.assign` with the attachment's account and the chat's project (or `project` given), returns the root id (§10 fleet_assign); a `project` the account does not own → 403 (G9); `cancel`/`retry` → engine events, a finished pipeline's cancel answers cleanly; `answer { question, text }` → the `answer` event at the `user` rung; `approve { ask, scope }` → `PolicyGate.approve` as the peer's account; `approve { spec }` records an ahead-of-time merge approval (§4 Merge); `approve { check }` / `deny { check, notes }` complete a pending `user` check (G15); `grants` lists active grants; `revoke { grant }` revokes; `status` returns counts per state for the account and the band's fields (running, queued, asks pending, endpoint health, §9 band); `endpoints` returns the monitor's view, with key status only for an allowlisted peer (G10).

### Item 7: router key and monitors

**7a. ESA engine config, the router key file, `fleet router-key set`.** Files: `src/router/{esa-config,router-key}.ts`, `src/cli/fleet.ts`, `test/router/{esa-config,router-key}.test.ts`, `test/cli/router-key-set.test.ts`. Depends on 2a, 1a.
Tests:
- `buildEsaConfig` (§12 esa-profiles.json, §2a): `router.url` from `endpoints.json` `base_url` (ESA strips a trailing `/v1`); `router.api_key_cmd` is `cat '<config>/router.key'` with the path shell-quoted (a path with a space and a quote works); `state_dir` = `<state>/esa`; `profiles` = `esa-profiles.json`; `sandbox.masked_paths` = `[<config dir>, ~/logins, <socket dir>]` and none of them covers the state dir, the worktrees or `~/projects` (§12 "no mask may cover ..."); `questions.timeout_s` null; `pi.extra_extensions` `[]`; `~/.config/external-subagents/config.json` is not read (point `HOME` at a temp dir holding a poisoned one and assert nothing of it appears); an invalid profile throws ESA's validation message at fleetd startup. The per-type caps, tools and relay settings are step 2 item 1 and extend this one function.
- `makeEngine`: `project_config: false` and `requester: 'fleetd'` are passed (assert through a spy on the constructor options or `engine.cfg`); the constructor makes no request (a `FakeRouter` with `apiKey` set records no credentials).
- key from the file, not the environment: with `ESA_ROUTER_API_KEY=wrong` in the parent environment and `router.key` holding the right key, after fleetd's startup step a `GET /router` through `engine.router` carries `Bearer <file key>` (FakeRouter `credentials`) (§2a, §12).
- `fleet router-key set` (§8): reads the key from stdin to EOF, trims it, writes `<config>/router.key` mode 0600 by atomic rename, prints nothing containing the key on stdout or stderr (assert on captured output); empty input → exit 1, file unchanged; an existing key is replaced; with a TTY stdin (G28) it prompts on stderr and turns echo off (tested through a pseudo-terminal only if `script(1)` is available, else skipped); it makes no socket call (§2b "write their files directly").
- key file mode: a `router.key` readable by group or other → the monitor's health is `config_error key_mode` (G28).

**7b. Discovery and monitors.** **Step 2 note (from 7b's review):** step 1 writes a swap row only when the swap ends; step 2's scheduler needs it opened at the first `loading` poll, so `openSwaps`, `held` and `waiting` work and a crash mid-swap keeps the row. **Gate (from 7a's final review):** every router call goes through `readRouterKey` first and is skipped on any failure: ESA's `api_key_cmd` (`cat`) passes the file through unchecked, so a malformed key would otherwise reach ESA's `Authorization` header, whose error message contains the value. Files: `src/router/{status-types,discovery,limits,swaps,monitor}.ts`, `test/router/{discovery,limits,swaps,monitor}.test.ts`, `test/helpers/router-fake.ts`, `test/fixtures/router/{status-basic,status-null-slots,status-loading,status-stats0}.json` (hand-written in the real shape of §0; replaced by a captured body at 7c), `test/fixtures/router/models.json`. Depends on 7a, 3b, 2b.
Tests:
- status-types: `parseStatus(json)` accepts the fixtures; a body missing `models` or with a non-object model → `bad_response` (fleetd validates the untyped `serverStatus()`, §0).
- discovery (§5 `/v1/models`): `n_ctx` from `context_length`, else `max_model_len`, else `meta.n_ctx`; `vision` true when `architecture.input_modalities` includes `image`; a model an ESA profile names that the router does not list → a model view with `limitError` "not on the router" (no crash).
- residency (§5 `/router`): `resident` from `instances`; `gpu_status` `loading` reported per GPU; nothing reads the allocation policy beyond `model_gpus`.
- limits (§5 Per-model limits, ruled 2026-10-19): `slots` 4, no override → `maxParallel` 3; override 2 → 2; `slots` null and no override → `maxParallel` null with `limitError` "set max_parallel in endpoints.json for <model>" (the band's config error); `slots` null with override → the override; `slots` 1 and no override → as null (G24).
- swaps (§5 Swap log): a poll sequence (resident A, then GPU `loading`, then resident B) records one swap row `model_left A, model_loaded B` with start at the first `loading` poll and end at the first poll with B ready and the GPU not loading; a residency change with no `loading` poll seen still records a swap with start = end = that poll (G23); `held`/`waiting` lists are `[]` in step 1 (attempts are step 2); `model_stats.load_ms_ewma` is updated from the swap's duration.
- health (§5 Endpoint outage, §8): `router.key` missing → `config_error key_missing`, no HTTP request made (FakeRouter `credentials` empty), and an owner issue naming the key file; key file then written → next poll is `up` with no restart (§0 key behaviour); FakeRouter `apiKey` set and a wrong key → `config_error auth` with an owner issue naming the key file, never retried in a loop faster than the poll; router stopped → `down unreachable` after `down_after` (default 2) consecutive failures, `up` on the first success; each transition is written to `endpoint_state` and emitted once; an observation row per poll kind is kept (`observations`), pruned to `retention_days`.
- monitor scheduling (`FakeClock`): `/router` every `router_poll_ms` (default 15 s) and `/status` every `status_poll_ms` (default 5 s) (G23); `refresh()` reads both at once and resolves with the new view (§5 "before every launch decision"); `stop()` leaves no timer.
- against ESA's fake (`RouterFake`): end to end through `makeEngine(...).router` with FakeRouter `apiKey` set: discovery, residency and a null `slots` on `/status` produce the views above; FakeRouter's own `/router` `models` (its `modelFacts`) with `slots` null is read too, so one null-slots path runs against ESA's code unchanged.

**7c. Live `/status` check (exit of the item, needs the owner's router key).** Files: `test/live/router-status.live.test.ts`, run with `npm run test:live` against `localhost:11434` using `<config>/router.key` of a dev config dir; skipped unless `FLEET_LIVE_ROUTER=1`. Asserts the fields §5 reads exist with the types of §0 (per GPU state, per model state, inflight, `slots` int or null, queued, leases, replicas' slot stats), saves the body (with lease holders and ids as returned, which the router already redacts) as `test/fixtures/router/status-live-<date>.json` for 7b's fixtures, and records the result in SPIKE.md and DESIGN.md §13 per BUILD-PLAN step 0. It reads only; it triggers no load or swap (CLAUDE.md: the GPU is shared). Waits on the owner's queue item "router key `fleetd`".

## 4. Dependency graph and parallel groups

```
1a ──┬─► 1b
     ├─► 2a ──┬─► 2b ─────────────┬─► 6b ──► 6c
     │        ├─► 4a ──┐          │    ▲      ▲
     │        ├─► 5a ──┼─► 5c ────┼────┼──────┤
     │        ├─► 5b ──┘   ▲      │    │      │
     │        └─► 7a ──► 7b ──────┼────┼──────┤ ──► 7c (owner's key)
     ├─► 3a ──► 3b ──┬─► 4b ─► 4c ─► 4d ──────┘
     │               └────────────────(5c, 6b, 7b use 3b)
     └─► 6a ─────────────────────────────►6b
```

- **G0:** 1a (one commit; everything else starts from it).
- **G1, in parallel after 1a:** 1b, 2a, 3a, 6a.
- **G2, in parallel:** 2b (after 2a), 3b (after 3a), 4a (after 2a), 5a (after 2a), 5b (after 2a), 7a (after 2a).
- **G3, in parallel:** 4b (after 3b), 5c (after 5a, 5b, 3b), 6b (after 6a, 3b, 2b), 7b (after 7a, 3b, 2b).
- **G4:** 4c (after 4b, 4a) → 4d.
- **G5:** 6c (after 6b, 4d, 5c, 7b); then the lifecycle wiring of every item into `main.ts` and one daemon end-to-end test (start a dev fleetd on a temp state and config dir with a `RouterFake`, attach, `create_task` with `linear.json`, `status`, `SIGTERM`).
- **7c** whenever the owner's key exists; it does not block step 1's other items, but step 1 is not done until it has run.

The critical path is 1a → 3a → 3b → 4b → 4c → 4d → 6c. Start 4b's test-writing as soon as 3b's tests are committed: the store API in §2.3 is the contract.

## 5. Who does each sub-item

Local models fit a sub-item whose failing tests already exist, that touches one module, whose inputs and outputs are fully typed in §2, and whose context (brief, this plan's section, the cited DESIGN.md text, the files it edits) stays under about 40k tokens. Everything security-sensitive or design-heavy goes to a Claude subagent. Local ESA jobs have no network: dependency installs are done by the orchestrator.

| Sub-item | Test-writer | Implementer | Why |
|---|---|---|---|
| 1a scaffold | Claude | `scaffold` (files) + orchestrator (`npm install`) | mechanical, but needs the network to install |
| 1b daemon, lock | Claude | Claude | process and lock semantics, signals |
| 2a schemas | Claude | `implement` | zod mirrors §2.2; mechanical once tests exist |
| 2a fixture tree | `scaffold` | — | JSON from §2.2 and §3 item 2a |
| 2b loader, watcher | Claude | Claude | fs.watch debounce, last-good, cross-refs |
| 3a DDL | `scaffold` writes the tests from §2.3; Claude reviews | `scaffold` | DDL is §2.3 verbatim |
| 3b repos | Claude | `implement` (one repo file per ESA job) | SQL queries against fixed tests |
| 4a validation | Claude | `implement` | rule list is explicit |
| 4a fixture templates | `scaffold` | — | JSON from §3 item 4 |
| 4b state machine | Claude | `implement` | a transition table, fully specified |
| 4c engine | Claude | Claude | instantiation, spawn/join, transactions and effects |
| 4d routing, ladder, delta | Claude | Claude | the design-heavy core |
| 5a paths, classify, keys | Claude | `implement` | table-driven |
| 5a bash segmenter | Claude | Claude | security-sensitive parsing |
| 5b citations | Claude | `implement` | well specified |
| 5c gate | Claude | Claude | async held calls, abort, scopes |
| 6a addon | Claude | Claude | C and N-API, the step 0 check |
| 6b server | Claude | Claude | allowlist, protocol, liveness |
| 6c handlers | Claude | `implement` | thin adapters once 6b, 4d, 5c exist |
| 7a ESA config, CLI | Claude | `implement` | small and typed; the CLI's TTY part Claude reviews |
| 7b fixtures (`/status` bodies) | `scaffold` | — | from §0's shape |
| 7b monitor | Claude | Claude | timers, health, swaps, the ESA wrapper |
| 7c live check | Claude (orchestrator runs it) | — | needs the owner's key and the live router |

Profiles: `scaffold` = Qwen3.8-Flash-Next (more context, one slot, slower to swap in); `implement` = Qwen3.8-27B (slightly stronger at code, two slots). Batch the `scaffold` jobs together and the `implement` jobs together, to keep swaps few (BUILD-STATUS allows swaps freely, but each costs time).

## 6. Item 6's native addon for `SO_PEERCRED`

**Options.**

| Option | Shape | For | Against |
|---|---|---|---|
| A. N-API addon, node-gyp | `binding.gyp` + `native/fleet_native.c` (pure C, `#include <node_api.h>`), built by `npm install` with `nodedir=/usr` in the root `.npmrc` | the standard path; N-API source-stable across Node versions, but Debian's `common.gypi` links `-lnode` (`libnode.so.127`), so the built `.node` needs a rebuild per Node major; offline against Debian's headers; the same mechanism step 2's bootstrap checks for other projects | needs python3, make and a compiler on the build host |
| B. N-API addon, plain `cc` | `cc -shared -fPIC -O2 -I/usr/include/node native/fleet_native.c -o build/fleet_native.node` from an npm script | no python or gyp; one line | non-standard; flags by hand |
| C. Helper process per connection | spawn `python3 -c 'import socket,struct; s=socket.socket(fileno=3); print(struct.unpack("3i", s.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)))'` with the socket fd as stdio 3 | no compiled code | ~20–40 ms and a process per acting call; a Python runtime as a security dependency |
| D. An npm package (`unix-socket-credentials` and similar) | a dependency | none written | unmaintained, still node-gyp, a third-party native module in fleetd's trust base |

Recommended: **A**, with B as the fallback if node-gyp misbehaves; C only if no compiler may be used on the deploy host (step 7 builds the release, so this should not arise). D is rejected.

**The addon** exports one function, `peerCred(fd: number): { pid, uid, gid }`, which calls `getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &ucred, &len)` and throws a JS `Error` with `code` set to the errno name (`ENOTSOCK`, `EBADF`, ...) on failure. About 40 lines. `src/socket/peer.ts` gets the fd of an accepted connection from `socket._handle.fd` (undocumented, present on Unix `Pipe` handles), checks it is an integer ≥ 0, and calls the addon. `flock` is not in the addon unless item 1b's lock tests fail (§1).

**The step 0 check** (BUILD-PLAN step 0 "`SO_PEERCRED` through a native addon in Node 22"; record in SPIKE.md and DESIGN.md §13):
1. `npm install` at the repo root (the workspace) builds the addon offline with `nodedir=/usr` (no download from nodejs.org: run with the network namespace cut, e.g. `unshare -rn npm run native`, and confirm it succeeds).
2. On Node 22.22.1, an `http.Server` listening on a Unix socket gives an accepted connection whose `socket._handle.fd` is a real fd, and `peerCred` on it returns the client's pid, uid and gid (client: a spawned `node -e` doing `http.request({ socketPath })`).
3. Credentials are those at `connect()`: a client that connects, then changes nothing, keeps its values across two requests on one keep-alive connection.
4. Second uid without root: the client run through `unshare --user --map-root-user --map-auto setpriv --reuid=1 --regid=1 --clear-groups` is reported with the outer uid from its `uid_map` (expected 100000), not 1000.
5. Later, at step 7, re-run 2 and 4 with fleetd as `fleet` and the client as the owner, and as `fleet` (the real refusal), per DESIGN §2b Deploy.

If 2 fails (no fd), the fallback is option C's fd passing, which has the same need for an fd; then the server must be a `net.Server` created with `pauseOnConnect` and its handle's fd read differently. Record whichever holds.

**Testing a refused `fleet`-uid peer with one uid available.** Three layers:
1. `authorizePeer` unit tests with synthetic `PeerCred`s: fleet uid → `fleet-uid`; an account's uid → that account; other → `not-an-account`; `dev` → the fleetd-uid-equals-owner case accepted.
2. Server tests with an injected `peerCred` (the server takes `peerCred` as a dependency), so every acting and non-acting call is exercised for each peer kind without real credentials.
3. One end-to-end test with real kernel credentials and two uids from the subuid range (6b): the server runs as the test's uid with `fleetUid` configured as the outer uid of the namespace's uid 1, and an account's `unix_user` resolving (fake `UserResolver`) to the test's own uid. The second-uid client is `node -e` with an inline script (it cannot read the repo, §0), connecting to a socket in a world-searchable temp dir whose socket is mode 0666 for this test only. It must get 403 `fleet-uid` on `approve`; the test's own connection must reach the handler. Skipped, with the reason printed, where `unshare --map-auto` is unavailable.

## 7. Gaps where DESIGN.md is silent (proposed defaults; building continues on the default)

Each is a proposed doc change for BUILD-STATUS's list, not a ruling.

- **G1. Validation library.** Proposed: zod 4 as fleetd's second dependency (ESA's own), for config files and socket bodies. Alternative: hand-written checkers in `src/util/check.ts`.
- **G2. Dev paths beyond `--state-dir`.** Proposed: `--config-dir` (default `~/.config/fleet`) and `--socket` (default `~/run/fleetd.sock`, or `<state-dir>/run/fleetd.sock` when only `--state-dir` is given), so a dev fleetd shares neither the production config nor its socket (§8 says only `--state-dir`).
- **G3. A bad config file.** Proposed: never fatal; at startup a bad file's entity is absent, on reload the last good version stays; every error is listed in `status` and the band; unknown keys are errors, not ignored (as ESA treats `.esa/config.json`).
- **G4. Template schema and traversal.** §4 says the schema is settled in implementation. Proposed: §2.4's `NodeDef` fields and the traversal rule there (lazy instantiation in list order; revise nodes entered only by send-back and followed by `returns_to`; a send-back creates the target alone, depending on the check, and the walk resumes from the target).
- **G5. The pipeline root and the implicit spec parent.** Proposed: the root is a container task (`node '@root'`, no function, no performer) holding the root fields; a template declares `parent: { template, spawn_node }`, and a direct assignment creates that parent with the nodes before the spawn node already `done`, `created_by: fleetd`.
- **G6. Who sets the poll interval for attachment expiry.** Proposed: fleetd, `policy.json` `poll_interval_ms` (default 5000), returned by `attach`; expiry after `attachment_expiry_polls` intervals (default 3).
- **G7. Wire shape.** Proposed: `POST /v1/<call>`, JSON in and out, `{ ok, data | error { code, message } }`, every call but `attach` carries `attachment`, an unknown or expired one answers 410 `reattach`, bodies capped at 1 MiB; step 1 implements the calls listed in §2.6 and answers 501 for the rest.
- **G8. Resolving `unix_user`.** Node has no `getpwnam`. Proposed: `getent passwd <user>` once at config load and on change, so NSS users work; unknown user → the account loads with no uid and can make no acting call.
- **G9. Dev fleetd running as the owner.** In production fleetd's uid is `fleet` and every `fleet`-uid peer is refused; a dev fleetd runs as the owner, whose uid is then both. Proposed: the refused uid is fleetd's own (`fleetUid`, a dependency of the server and of `authorizePeer` defaulting to `process.getuid()`, so tests can set it); an account whose `unix_user` is fleetd's uid is a config error unless `--dev`, which accepts it and shows "dev" in `status`. Also: an attach from an account's `unix_user` uid must claim that account, and `create_task` in a project of another account is refused. Amended 2026-10-20 (6b test review): an attach from a uid that is neither an account's `unix_user` nor fleetd's uid is refused (403 `forbidden_peer`, reason `not-an-account`, no attachment), since 6c's `create_task` trusts the attachment's account. An attach from fleetd's uid may claim any account (issue chats), and that rule wins under `--dev`, where fleetd's uid is the owner's: the owner may then attach for another account. The body is checked (400) before the claim (403). Amended 2026-10-20 (6b review): an attachment is bound to the uid that attached; a call carrying another uid's attachment id gets 410 `reattach`, so an id is not a bearer token. Acting identity still comes from the peer uid.
- **G10. "Token and key status".** Proposed: `token` (step 2) is an acting call; the router key's status is part of `endpoints`, returned only to an allowlisted peer, the rest of `endpoints` to anyone.
- **G11. Which types are read-only.** Proposed for v1 (A-P2 open): every Anthropic type is read-only and every local type writable; a field comes with A-P2 if it rules for writable Anthropic types.
- **G12. "Whatever a type marks grey" and MCP calls.** `agents/<type>.json` has no field for it. Proposed: `grey?: string[]` of tool names, `Bash:<prefix>` or `server:tool`, each `needs-human`; an MCP tool in the type's `mcp` list is `needs-human` until granted, one not in it is denied (§1 lists MCP tools among what reaches past the sandbox). No v1 type declares MCP, so the second half is cheap to change.
- **G13. Bash parsing and the git list.** Proposed: §3 item 5a's segmenter; anything it cannot parse is denied only for a type with `bash_prefixes` (others are allowed by default, §6), but the git deny list is applied to every segment it can find. Besides §6's six, deny with the same reason the other ref-moving commands: `reset`, `checkout -b|-B`, `switch -c|-C`, `tag`, `merge`, `rebase`, `cherry-pick`, `revert`, `am`, `stash`, `fetch`, `pull`, `gc`, `prune`, `worktree`, `notes`, `replace`, `symbolic-ref`, `filter-branch`. They fail on the read-only git dir anyway; the deny gives the clearer error. Also denied: `git -c alias.<x>=...` (an alias can run any of them). `git branch <name>`, `branch -m|-M|-c|-C` and `switch <ref>` also move refs but are allowed: they fail on the read-only git dir. The segmenter (5a tests, `test/policy/bash.test.ts` header) also strips the `nice`, `timeout`, `setsid` and `stdbuf` wrappers, treats a `$(...)` or backtick inside arithmetic (`$((...))`, `$[...]`, `((...))`) as a segment, and calls a command holding `${x@P}` unparsable. The fleet tools an agent may call are a closed set per backend (§10: `fleet_handoff`, `fleet_ask`, `fleet_verdict`, `fleet_answer`, `fleet_escalate` on `claude`, with `fleet_git_{log,diff,show,status}` only for a type with `git`; `fleet_handoff`, `fleet_escalate`, `ask_parent` on `esa`); any other name is denied. Known gaps, accepted because the read-only git dir and the absent network are the real control: an unparsable command for a type without `bash_prefixes`, a program that is an expansion (`$GIT push`, `git${IFS}push`, `$(echo git) push`), other runners (`xargs`, `sudo`, `find -exec`, `trap`, `coproc`), aliases from `GIT_CONFIG_KEY_n` or `--config-env`; listed in `test/policy/evaluate.test.ts`'s header. Types with `bash_prefixes` share the data-flow gaps, a value re-evaluated by a builtin or arithmetic running a command from a file the worker wrote (`test -v "$(cat f)"`, `echo $(( $(cat f) ))`), since a prefix list narrows and does not confine (DESIGN §6; bubblewrap confines).
- **G14. Approval-scope keys and normalised input.** Proposed: the task and type scopes key on §3 item 5a's `scopeKeyOf` (Bash: program plus first non-option word; file tool: tool plus the matched executable-config entry or directory; MCP: `server:tool`), shown to the approver. Amended 2026-10-20 (5a test review): a grey Bash call is keyed by the segment that matched the grey entry, not the first segment, and each grey-matching segment must be granted on its own, so a grant of `npm test` leaves `npm test && npm publish` asking under `npm publish`; a write inside a writable home bind is keyed `<tool>:~/<bind path relative to home>`; "normalised input" for a replacement's recorded approval is canonical JSON with sorted keys and trimmed strings.
- **G15. Completing `user` checks and merge approval modes in templates.** Proposed: `approve { check }` and `deny { check, notes }` socket calls complete a pending `user` check, acting calls like the other approvals (so the second person approves only once N-P6 gives her a path, as BUILD-PLAN already says); a `user` node with `approval: "merge"` reads merge.json `approval` and any ahead-of-time approval.
- **G16. Executable config matching and "the card names it".** Proposed: an entry ending in `/` matches that directory at any depth, any other entry a file of that name at any depth; the card names files through a `files` list in its input, which becomes `task.namedPaths`.
- **G17. File-tool writes to the artifact dir; glob patterns.** §6's policy bullet names only the worktree and, for reads, the exchange dir, while §4a has agents write one-off files to their artifact dir. Proposed: reads and writes allowed in the artifact dir; Glob, Grep and find patterns checked by their static prefix.
- **G18. Where per-project `merge.json` lives.** Proposed: `projects/<source>/<org>/<repo>.merge.json` beside the project file, never in the repo (§4 Bootstrap: policy comes from fleetd).
- **G19. How a ladder rung is carried out.** Proposed: each rung is a task node of the pipeline (`node '@escalation'` or `'@question'`, function `check`, performer `judge`, the `fable` agent type, or `user`) with an `escalations` or `questions` record; its verdict resolves the escalated or asking task. Fable is an Anthropic agent type named `fable`.
- **G20. A cancelled dependency.** §4 says deps must reach `done` and defines `dep-failed` for a failed dep. Proposed: a cancelled dep also makes the task `dep-failed`, so routing decides (usually cancel with it).
- **G21. Clarification vs scope change, and pausing cards.** Proposed: the reviser's `fleet_verdict` notes carry `kind: clarification | scope-change`; on a scope change the engine sets `waiting_reapproval` on each of the spec's unintegrated card pipelines (not on the spec, whose re-approval user check must still run) and clears it after re-approval; the flag keeps that pipeline's own queued tasks from becoming ready (running ones finish their attempt), and the store does not cascade it to child pipelines (3b's `readyCandidates` reads only the task's own pipeline). This is not a hold or `/fleet pause`.
- **G22. An external check's failure.** Proposed: an `external` check node may name `send_back` like any check; with none, failure escalates at `fleetd` (ruled 2026-10-20 for 4c: the task ends `escalated` with a trigger, even in `qa-like`). Letting the QA run see a CI failure is step 2's template data, e.g. the CI check declaring an `out` artifact (its report) that `qa` reads, with failure then routed by that template's own rule (a send-back cannot target `qa`, which comes after the check, 4a).
- **G23. Monitor timing and swap detection.** §5 says `/router` is polled "slowly and before every launch decision". Proposed defaults in `endpoints.json` `monitor`: `/router` every 15 s, `/status` every 5 s, down after 2 consecutive failures, up after 1 success; a swap starts at the first poll showing a GPU `loading` and ends at the first poll with the new model resident and that GPU not loading. Ruled 2026-10-20 (7b test review): only `/status` reads feed swap detection (per GPU from each `ready` model's `gpus`), so `/router` and `/status` disagreeing never makes a swap; swaps are per GPU, one row per GPU whose model changed and none for an unchanged GPU (GPU 1 is the iGPU, §5); `held`/`waiting` are stored as `[]` in step 1. Failures toward `down_after` are counted per read kind (`/router`, `/status`, `/v1/models`), so one always-failing read cannot be masked by another's successes; the first real health assessment after start is always written and emitted.
- **G24. A model with one slot.** `slots − 1` is 0, so fleetd would never launch on it (Flash-Next has one slot today). Proposed: treat 0 like null: launch nothing and show "set `max_parallel`" in the band until `endpoints.json` sets it; the owner then chooses between using the only slot and keeping it free.
- **G25. Steering with several candidates.** `local_equivalent` is a single type, so Haiku's choice (§4 Routing) never arises in v1. Proposed: keep `chooseType` as a port, called only with two or more candidates (e.g. from a future list-valued `local_equivalent`).
- **G26. Citation rules not in §4a.** Proposed: a result or question tool with no citation groups is refused only where the template's node declares outputs (a fact sheet must cite); audio and image citations are shape-checked in step 1, their media checked when the first non-text template comes.
- **G27. ESA's fake router `/status`.** BUILD-PLAN asks for tests against `test/fake-router.ts` with a null `slots`, but its `/status` is not the router's shape. Proposed: fleetd's `RouterFake` wrapper now (§1 Test layout); raise R17 with ESA: FakeRouter's `/status` mirrors the router's `status_report`, with per-model `slots` settable to null. Also optional for ESA: export `validateProfiles`/`validateRest` (fleetd's `loadConfig` route works without it).
- **G29. A task requeued without using an attempt.** §4 States has no transition back from `running` for an outage or a restart, while §5 and §6 say such attempts are resumed or replaced with no attempt used. Proposed: `running → queued` (and `assigned → queued`) for those cases, with the attempt n kept and the next claim a replacement session under the same `attempts` row; a failed attempt's retry is n+1.
- **G30. `priority`.** §4 says it orders work within one model's ready work but gives no type. Proposed: an integer, default 0 (`policy.json`), higher first, ties by age.
- **G28. Router key file details.** Proposed: a key file readable by group or other is refused (`config_error key_mode`), as ssh does, since the owner reads fleet state through group `fleet` (§2b); `fleet router-key set` with a TTY stdin prompts on stderr with echo off, otherwise reads stdin to EOF; with no key file fleetd makes no router call at all (the deployed router has keys on, §13), and raises the owner issue §8 describes.
- **G31. Config values and locations no doc gives (2a).** Proposed: `policy.json` defaults `ask_issue_after_ms` 1 h, `stop_ignored_denies` 3, `retention_days` 30, `stale_days` 14, `parcel_caps` 100 MiB total / 50 MiB per file / 100 items, `token_expiry_warn_days` 30, `min_release_age_days` 7; `loops.json` `ngram` `n` 8, `window` 2000 tokens, `threshold` 0.5 (a fraction in (0, 1]); `executable_config`'s default is §4 Bootstrap's list with husky's files as `.husky/`; an agent type's `system_prompt_file` is resolved relative to the config dir, prompts kept in `prompts/<type>.md`; `network: false` is the same as absent and is dropped from the parsed type, so `AgentType.network` stays `true | undefined` (only `true` is rejected, §15 D-P1); an account's `names` and `budget.windows` must be non-empty (every account has at least one usage cap for §5's levers to act on).
- **G32. `fleet router-key set` on a fresh install.** §8 has the command store the key but says nothing of a config dir that does not exist yet, as on a fresh install. Proposed: it creates the config dir (the default `~/.config/fleet` or `--config-dir`) recursively, each level it creates 0750 whatever the umask, leaves dirs that already exist as they are, and writes `router.key` 0600; only a path that cannot be a dir (a component is a regular file) is exit 1, with nothing created.
- **G33. Project checkouts.** DESIGN §12 does not say how a checkout path is written. Proposed: `checkout` is absolute (the config schema rejects anything else) and `fleet project add` stores its realpath, so the socket maps a cwd to a project lexically, with no `~` (whose home?) and no symlink lookups at attach time.
- **G34. Spawn and cancel edge cases left by 4c.** (a) A spawn over an empty list creates no children, so its join releases at once and the spec walks on to land with nothing integrated. Proposed for 4d: a zero-item spawn escalates at `fleetd` (trigger `spawn-empty`) instead. (b) A spec whose card pipelines are all cancelled releases its join the same way and lands nothing. Proposed: when every child of a spawn instance ended cancelled, the parent pipeline closes `cancelled` rather than walking on (a cancelled card under an implicit parent already cancels from the parent's root, 4c). (c) Cancel calls `ports.stopTask` only for a `running` worker; a worker task `assigned` (claimed, not yet started) or `needs-input` (asking, its session alive) is cancelled without one. Proposed: stop `assigned` and `needs-input` workers too.
- **G35. 4d readings the plan does not settle.** Proposed, as the 4d tests pin them: fleetd's rules settle only dep-failed on a cancelled dep among step 1's triggers (a commit-failure escalation's record sits on the already-`done` gate task, which is fine because its accept re-issues the effect), so every other escalation entering at fleetd climbs to the judge in the same transaction; the ladder's user rung (questions and escalations alike) goes to the engineer account on the second person's pipelines, while a template's user checks (spec approval, re-approval, merge approval) stay on the pipeline's account; a clarification with a `revised` card restarts that card from tests, one without is recorded and the escalated task retried; after a scope change the escalated task returns to `queued` under the pause; in a revision round, check-cards' accept spawns nothing while the spec's join still runs (the delta carries the change), and added cards go under that spawn so they hold its join; a delta-revised card's implement carries the scope-change verdict's `carry_snapshot`; a retry after a failed attempt is a new start for steering; QA found defects only when `defects` is a non-empty array, and the re-entry is a walk from decompose counted under `rounds.qa`. Open (from 4d's final review): a delta after QA leaves the old QA pipeline open, so its requeued task still runs though nothing waits on it; the delta should cancel it (a step 2 tidy-up, it costs work, not correctness).
