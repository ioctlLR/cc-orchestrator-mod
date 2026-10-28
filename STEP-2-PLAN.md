# Step 2 plan: agents and git (the parts that need nothing from the owner)

Agent-only document (no human section, per `~/.claude/user-memory/project-docs-format.md`). The owner's view of progress is BUILD-STATUS.md.
What changed: created 2026-10-20 11:52 -05:00 by the step 2 planning subagent.

## Orchestrator digest

Scope: BUILD-PLAN step 2, items 1–3 and 5–9, plus step 1's carry-overs (item 0). Item 4 (the Anthropic half) is WAITING on the owner's `claude setup-token` and the A-S checks: seams only (§1 "Anthropic seams"), no sub-items. Process: BUILD-STATUS "Agent detail" exactly (test-writer → test review → implementer → review → final review → commits by path; 3 tries, then Fable). Vocabulary: DESIGN §0. Gaps: §6, G36–G60.

**Before anything launches a job:** 0a. The vendored ESA copy has no `extensions/esa.ts` and no `assets/forwarder.mjs`, which `dist/pi.js` and `dist/sandbox.js` load by relative path, so every delegate from fleetd fails today. ESA's working tree is also dirty (uncommitted `waitForStop`, `engine_pid`, a `paused` state after an answer): vendor from a commit.

**ESA verified against `node_modules/external-subagents/dist/*.d.ts` and `../external-subagents/src`** (§0 table): X1–X7, X9–X12 and R1–R9, R11, R12, R14–R16 are built. X8 is partly built: `timeout_s: null` and per-delegate `max_questions` exist, but `ask_parent`'s citations are ESA's flat `[{ path, lines: "12-40" }]` (≤20, question ≤500 chars), not fleetd's groups, and the gate validates `ask_parent` as groups (G37, R19). R17 (fake router `/status` in the router's shape, G27) was never sent to ESA and is not built. X5 confirmed: `delegate({ worktree, commit: false, job_dir })`, the worktree must be a checkout top, the engine binds its git common dir read-only.

**Dependency graph** (→ = must finish first; §4 has the full form):
```
0a → 1a,1b,1d → 1c → 5a,5b → 7b,7c → 8b → 9b
2a → 2b → 2c → 7a → 6c → 9b          3a → 3b → 6a → 6b,6c,6d → 9b
0b → 6d (cleanup effect)   0c → 8b   0e → 1c,7a   8a → 8b   9a → 9b   6d → 8c
```

**Parallel groups** (disjoint files inside a group):
- P0 (start now): 0a, 0b, 0c, 0d, 0e, 0f, 2a, 3a, 8a (tests first), 9a.
- P1: 1a, 1b, 1d (after 0a); 2b (after 2a); 3b (after 3a).
- P2: 1c (after 1a, 1b, 1d, 0e, 2b); 2c (after 2b); 6a (after 3b, 2b).
- P3: 5a, 5b (after 1c); 7a (after 2c, 0e); 6b (after 6a, 3a, 1c); 6d (after 6a, 2c, 0b).
- P4: 6c (after 6b, 7a); 7b, 7c (after 5b; 7b also 2c, 5a); 8c (after 6d).
- P5: 8b (after 8a, 1c, 1d, 5a, 7c, 0c). P6: 9b (after everything).
Critical path: 0a → 1b → 1c → 5b → 7c → 8b → 9b. Start 8a's tests and 6b's ecosystem tests early.

**Sub-items** (who: T = test-writer, I = implementer; C = Claude subagent; `impl` = local `implement`, `scaf` = local `scaffold`):
| # | What | T / I |
|---|---|---|
| 0a | vendor `extensions/`, `assets/`, the ESA commit; real-pi smoke vs FakeRouter (sandbox off) | C / C |
| 0b | effects outbox: `effects` table, engine writes ops in the tx, `resumeEffects()` at start, idempotent ports | C / C |
| 0c | swap row opened at the first `loading` poll; held/waiting setter for the scheduler | C / impl |
| 0d | a delta after QA cancels the old QA pipeline (4d's open note) | C / C |
| 0e | `FleetPorts` composing sub-ports; artifacts on disk + `artifacts` index (G47) | C / impl (artifact port) |
| 0f | R17–R19 listed in BUILD-STATUS.md for the owner to raise with ESA (ESA's tree is someone else's work in progress; this build does not edit it) | — |
| 1a | ESA engine config: `pi.context_files: false`, `yield.mode: never`; the 401 and router-error path | C / impl |
| 1b | `buildDelegate` (X4–X7 options) and the result-tool schemas (X6) | C / impl |
| 1c | `EsaBackend`: one attempt per job, policy hook → gate (X1), events → store (X2), endings → engine events (X6, R3, R11) | C / C |
| 1d | `LeasePool`: shared lease per model (X4, R5), `wanted`/`waiting` facts | C / impl |
| 2a | git runner with fleetd's own env (G43); `fleet project add` with dev bare clones, realpaths (G33, G42) | C / C |
| 2b | spec and card worktrees and branches | C / C |
| 2c | gate commits (idempotent, G44), snapshots with the `.gitignore` check, `snapshotAndReset`, `ownsRef`, write-tree hash; snapshots repo | C / C (+ impl: repo) |
| 3a | CONNECT egress proxy on a Unix socket, host allowlist, refused log (G48) | C / C |
| 3b | forwarder copy (G38); fleetd's bwrap lines: script (no network) and net (via forwarder) | C / C |
| 4 | **WAITING** (setup-token, A-S1–A-S8): Anthropic launcher, control protocol, stream-json, tokens, mod agent role | — |
| 5a | questions (G37 adapter, X8), harness question (G39), stop with handoff (X9, R6), replacements incl. startup (X10, G59) | C / C |
| 5b | event recorder: sessions + conversation ids (X11), hold/wait ledger (R7), spill (X12), summarizer (R14) | C / impl |
| 6a | script-run framework: report files, tracked-change check, per-spec mutex | C / C |
| 6b | bootstrap fetch/build split per ecosystem, policy check, toolchain refusal, resync (G49–G51) | C / C (+ impl: per-ecosystem drivers) |
| 6c | pre-judge (`script:test`) and integrate with recovery, conflict list, red report | C / C |
| 6d | land (build; pr against a fake forge), merge, `external:ci` poll, cleanup + stale/retention (G46) | C / C |
| 7a | git-backed `TreeView` (replaces `NO_TREE`), exchange dirs, first-turn manifests | C / impl |
| 7b | loop detection (sequence × tree hash, n-gram, no-progress) and the stop | C / impl (detector), C (wiring) |
| 7c | active time ledger and budget (G52) | C / impl |
| 8a | scheduler planner (pure): ordering, quantum, wait classes, limits, yield, pause | C / C |
| 8b | scheduler loop: promote → `prepareClaim` → claim → launch; holds; outages; pause/resume/stop; startup | C / C |
| 8c | socket calls `result`, `guide`, `gc` (G56, G57) | C / impl (fan-out) |
| 9a | `spec`, `software`, `qa` templates and local agent types as data (G55) | scaf / C review |
| 9b | wiring (`FleetPorts` replaces `StepOnePorts`), `ScriptedBackend` (G54), exit run (G60) | C / C |

**Local-model rules** (BUILD-STATUS): Claude writes the shared module, one or two exemplars and typed stubs first; each local job gets 2–3 stub files and one small test file (~50k context). Local jobs cannot run real `pi`, `bwrap`, `claude` or network tests (their sandbox hides HOME): those tests live under `test/integration/` and the orchestrator runs them. Commit before delegating; review `esa/<job>` with `git diff`; take files with `git checkout esa/<job> -- <paths>`.

**Step 0 checks that need nothing from the owner and gate this step or step 4** (spike rules, CLAUDE.md: engine checks only in an already-trusted git root, under `env -i` plus HOME, PATH, locale, TERM and `XDG_RUNTIME_DIR`, distinct session names, cleanup with `claude agents --json --all`, `claude stop|rm <id>`, logs under `~/.cache/fleet/spike/`, results in SPIKE.md and DESIGN §13):
- `$.prompt.submit` during a running turn and over unsent typed text (gates step 4's digest delivery only). The plugin reference already says a submit "starts a turn of its own once the session is idle (never folded into a running turn)": confirm once, and test the unsent-draft case.
- btrfs reflink from a cache dir into a worktree across two bind mounts (`~/.cache` is btrfs; `/tmp` is tmpfs, so run it under `~/.cache/fleet/spike/`): `cp --reflink=always` and uv `UV_LINK_MODE=clone` inside bwrap. Gates 6b's cost note only.
- uv's offline sdist build from a find-links dir (uv 0.12.21 is installed). Gates 6b's uv driver.
- node-gyp with `--nodedir=/usr` offline for a project other than fleetd (fleetd's own addon is done, SPIKE.md §8). Gates 6b's npm build step.
- fleetd's flags and environment over each tool's repo config: uv now; npm needs the fleet's own npm ≥11.10 (Debian's is 9.2: install one into a dev prefix with network, orchestrator); pnpm and cargo are not installed, so their checks wait for the first project that uses them (6b tests them with fake binaries).

**Needs the owner (not on this step's build path):** the router key (step 1's 7c, and 9b's live exit run with Flash-Next; the scripted exit run needs nothing); `setup-token` (item 4); the `fleet` user (bare clones as `fleet`, the push and gc check, step 7); GitHub tokens (a real `pr` land, step 7). Later lines: `fleet deploy` decides how the bins run (step 7); the `token` call stays 501 until item 4 (the `fleet token set` CLI is built and needs no socket).

<!-- agents: read the whole file. -->

## 0. Facts found while planning (load-bearing)

- **The vendored ESA copy cannot run a job.** `scripts/vendor-esa.mjs` copies `package.json`, `dist/` and `test/fake-router.ts` only. `dist/pi.js` passes `-e <pkg>/extensions/esa.ts` (ESA `src/pi.ts:13`) and `dist/sandbox.js` runs `<pkg>/assets/forwarder.mjs` (`src/sandbox.ts:11`, used by `bwrapArgs` for every sandboxed job). Neither file exists under `node_modules/external-subagents/`. The extension imports `@earendil-works/pi-ai` and `-coding-agent`, which pi resolves for its extensions (ESA's own tests run the same file); 0a's smoke test confirms it from the vendored path.
- **ESA's tree is dirty.** `git status` in `../external-subagents`: uncommitted `src/engine.ts` (`waitForStop`, `waitEnds`, exported `TERMINAL`), `src/job.ts` (`engine_pid` in `job.json`; after an answer or a harness retry the job goes `paused` before `running`), `src/mcp/*` (`wait.ts`). The vendored `dist/engine.d.ts` has none of them. Pin step 2 to an ESA commit; 8b's state mapping must accept `paused` with `paused_reason` "answered; resuming".
- **ESA built-status, per item** (exports or options that prove it; "built" means in the vendored `dist/*.d.ts`):

| Item | Status | Proof |
|---|---|---|
| X1, R1, R12 | built | `DelegateSpec.onToolCall: PolicyHook = (job, { tool, input, call_id }, { signal })`; `policy.park_after_ms` (default 30000); events `policy_check`, `policy_parked`, `policy_verdict`, `policy_withdrawn` |
| X2, R7 | built | `Engine extends EventEmitter<{ job; event: [JobEvent] }>`; `JobEvent` has `at`, `tool_call`, `tool_result { is_error, duration_ms }`, `text`, `thinking`, `model_request { purpose, conversation_id } & ProxyRequest`, `lease`, `session_start`, `session_end`, `hold`, `held`, `hold_released` |
| X3, R4 | built | `engine.hold(id, { keepLease })`, `engine.release(id)`; `JobSnapshot.held { since, keep_lease, parked }` |
| X4, R5 | built | `engine.sharedLease(model, { pin })` → `SharedLease implements LeaseHandle { id, need, idle, subscribe }`; `LeaseEvent` `waiting { position, ahead }`, `granted`, `wanted { wanted_by }`, `lost`, `released`; `on_busy` with a `lease` throws |
| X5 | built | `DelegateSpec.worktree`, `commit`, `job_dir`; `Engine.callerWorktree` refuses a non-code job, `base`, `commit: true`, a dir that is not a checkout top; `job.ts` ro-binds the worktree's `git rev-parse --git-common-dir` (for fleetd, the bare clone) |
| X6, R2, R3, R11 | built | `result_tools: ResultTool[]`; `Ending { ended_by: EndedBy, error?: JobError { class: router\|auth\|harness }, handoff? }`; `PassThroughResult { result_tool, result }` |
| X7, R8 | built | `tools`, `system_append`, `ro_binds`, `rw_binds`, `home_binds` on `DelegateSpec`; same-path binds. `network` parked (D-P1) |
| X8 | **partly** | `questions.timeout_s: number \| null`, `DelegateSpec.max_questions` built. `ask_parent` (extension `esa.ts:230`) takes `{ question (≤500), options?, citations?: [{ path, lines?: "12-40" }] (≤20) }`: no groups, no headers. G37, R19 |
| X9, R6 | built | `engine.stop(id, { handoff: "model" \| "file" })` → `StopResponse { handoff?, snapshot }`; state `stopped` |
| X10 | built | `DelegateSpec.handoff` |
| X11 | built | `JobSnapshot.conversation_id`, `session_start { conversation_id }`, `model_request.conversation_id` |
| X12 | built | `DelegateSpec.spill_dir`; events `spilled { path, lines, tokens }`, `spill_overflow { path }` |
| R9 | built | `engine.router: RouterClient` (`status`, `serverStatus`, `models`, `listLeases`); used by step 1 |
| R10, R13 | nothing to build | R10 noted (MCP for local types later); R13 withdrawn |
| R14 | built | `model_request.purpose: "summarize"`, event `summarized { passes, input_tokens, path }`; summarizer text never in `text` events |
| R15 | built | `PendingQuestion.from?: "harness"`, options `retry`/`cancel`, no cap, no timeout; config `pi.start_retry_s` |
| R16 | built | `EngineOptions.project_config` (ESA 0475dfa); step 1 passes `false` |
| R17 | **not built, never sent** | `test/fake-router.ts` `/status` still `{ slots: { "local-a": … }, queue_depth }`; fleetd's `RouterFake` wraps it (G27) |

- **Not exported from `core` and wanted:** `FORWARDER` (`sandbox.ts`), `mountOrder`/`maskMounts`, and the session-file handoff builder (`dist/handoff.d.ts`: `sessionFiles`, `latestSessionFile`, `readMessages`, `buildFallbackHandoff`). `exports` names only `./core`, so a bare specifier subpath import fails; a `file:` URL import of `node_modules/external-subagents/dist/handoff.js` works (stopgap, G59). Raised as R18 (0f).
- **ESA defaults fleetd must override** (`src/config.ts` `DEFAULT_CONFIG`): `pi.context_files: true` loads the worktree's `AGENTS.md`/`CLAUDE.md` into every session, which §6 Minimal context forbids and which a worker can write (G40); `yield.mode: "cooperative"` (moot on a caller's lease, R5, set `never` anyway, G41); `questions.max_questions: 2` (per type, X8); `defaults.max_sessions: 6`; `pi.tools.code` `read,bash,edit,write,grep,find,ls` (replaced per type, X7). Step 1's `buildEsaConfig` sets only `router`, `state_dir`, `profiles`, `pi.extra_extensions`, `sandbox.masked_paths`, `questions.timeout_s`.
- **`bwrapArgs` always ends with the forwarder** (`-- node FORWARDER <port> <socket> -- cmd`), with `--unshare-all`, `/` ro, tmpfs `/tmp`, `/run`, HOME, `--clearenv`. fleetd's script runs need no forwarder, so fleetd builds its own line (3b, G38).
- **ESA's tests run real pi against `FakeRouter.script`** with `sandbox.enabled: false` (`test/helpers.ts` `setup`). pi is installed for the owner (`~/.local/bin/pi`, managed install `~/.pi/agent/install`); it is not in fleetd's `node_modules`. So fleetd's integration tests can drive real jobs without the owner, the GPU or the router key; local ESA jobs cannot run them (HOME is a tmpfs in their sandbox).
- **Step 1 seams step 2 replaces or fills:** `src/templates/step1-ports.ts` (`StepOnePorts`, refusing `commitGate`/`snapshotAndReset`, artifacts in memory), `main.ts`'s `NO_TREE` `TreeView` (so every citation fails closed until 7a), `steering: () => false`, `poll_wakes` → `[]`, `LATER_CALLS` (`result`, `guide`, `gc`, `pause`, `resume`, `stop`, `token` = 2), `endpoints` `held`/`waiting` `[]`, `TemplateEngine.prepareClaim` (claim throws while a steering choice waits; `test/templates/routing.test.ts:858`), effect ops as plain JSON (`templates/plan.ts`: `commit-gate { task, then }`, `snapshot-reset { task, root, to, then }`; every `Op` field is ids or JSON-sourced values, so an op round-trips through SQLite; `Effect.row` is captured at apply time and must be re-read by id on redelivery).
- **Store tables already there for step 2:** `attempts` (endpoint, model, account, defs, outcome, `ended_by`, `error_class`, failure, handoff, nudges, `policy_violations`, `active_ms`), `sessions` (`esa_job`, `conversation_id`), `snapshots (attempt, seq, ref, tree)`, `tool_calls`, `artifacts`, `manifests`, `swaps (held, waiting)`, `usage`, `pipelines.last_gate_commit`, `tasks.worktree`/`branch`. No repo for `snapshots`, `artifacts`, `manifests` yet; no `effects` table.
- **Host:** `~/.cache` btrfs, `/tmp` tmpfs; git 2.53, gh 2.46, uv 0.12.21, npm 9.2 (DESIGN needs ≥11.10), node-gyp 12.1, python 3.14; no pnpm, no cargo; bwrap 0.11.1; claude 2.1.304.

## 1. Layout and seams

```
fleetd/
  assets/forwarder.mjs                 copy of ESA's (3b, G38)
  src/
    esa/        config-extra.ts delegate-spec.ts result-tools.ts backend.ts events.ts leases.ts
                questions.ts replace.ts handoff-file.ts
    backends/   types.ts (AgentBackend) scripted.ts            (anthropic/ comes with item 4)
    git/        run.ts env.ts worktrees.ts commits.ts snapshots.ts tree-view.ts project-add.ts
    egress/     proxy.ts allowlist.ts
    sandbox/    bwrap.ts
    runners/    run.ts test-run.ts integrate.ts land.ts merge.ts external.ts cleanup.ts
                bootstrap/{index,eco,npm,pnpm,cargo,uv,pip,policy,toolchain,resync}.ts
    exchange/   dirs.ts first-turn.ts
    watch/      loops.ts active-time.ts
    scheduler/  plan.ts loop.ts wait-messages.ts
    ports/      fleet-ports.ts artifacts.ts issues.ts
    store/      effects.ts snapshots.ts artifacts.ts manifests.ts      (+ schema migration 2)
    socket/handlers/ result.ts guide.ts gc.ts pause.ts resume.ts stop.ts
    cli/        fleet.ts (+ `project add`)
  test/ esa/ git/ egress/ sandbox/ runners/ exchange/ watch/ scheduler/ ports/ integration/ e2e/ live/
config.example/ templates/{spec,software,qa}.json agents/*.json prompts/*.md        (9a; the rest is step 7)
scripts/vendor-esa.mjs                                                                (0a)
```

- **One backend interface for both engines** (`backends/types.ts`, §2.1). `EsaBackend` (1c) implements it now; `ClaudeBackend` (item 4) later; `ScriptedBackend` (9b) stands in for Anthropic types in dev and tests. The scheduler, loop detection, active time and the recorder read one `WorkerEvent` stream, so item 4 adds a producer, not consumers.
- **`FleetPorts`** (0e) implements step 1's `Ports` by delegating to sub-ports set by later items: `git` (2c), `workers` (`stopTask`, `deliverAnswer`: 1c/5a), `external` (6d), `issues` (store, as today), `artifacts` (disk, G47), `chooser` (first candidate until step 3's Haiku). `main.ts` swaps `StepOnePorts` for it in 9b; until then step 1's e2e keeps passing.
- **The outbox** (0b) sits inside `TemplateEngine`: the effect ops a transaction queues are inserted into `effects` in that transaction; after commit they are issued and settled. On startup, before the scheduler starts, `engine.resumeEffects()` re-issues every `pending` row in id order. Every port method is idempotent (§2.4).
- **Paths** (`daemon/paths.ts`) gain `projects` (G42), `run` (proxy sockets, `<state>/run`), `egress` (refused logs), `gitconfig` (G43).
- **Anthropic seams (item 4, WAITING; nothing to build now):** `ClaudeBackend implements AgentBackend` in `src/anthropic/`; it reuses `sandbox/bwrap.ts` `netLine` with the proxy allowlist `api.anthropic.com:443` (A-S4 adds or removes hosts), the gate's `check` from the wire hook's `hook_callback` (pacing delays the answer), `store.usage` for the windows, `WorkerEvent`s from stream-json, and stop via `priority: "now"` / `interrupt` / signals (§4 Loop detection). The agent-role mod registers its tools as `mcp__fleet__fleet_*`, so the gate's tool-name classifier must map `mcp__fleet__<name>` to `<name>` for `claude` backends (G61 in STEP-4-PLAN). Until item 4, a node performed by an Anthropic type is launched only by `ScriptedBackend` under `--dev`; otherwise it waits `ready` with the reason "Anthropic agents are not built yet" (G54). `fleet token set` is built (2026-10-27, `src/cli/token-set.ts`: it writes `accounts/<name>.token` 0600 directly); only the socket `token` call stays 501.

## 2. Interface sketches

A test-writer may rely on these; an implementer may add, not change, without updating this section.

### 2.1 Backends and worker events (`backends/types.ts`)

```ts
export interface LaunchSpec {
  task: TaskRow; attemptId: number; attemptN: number; type: AgentType; account: AccountName;
  worktree: string; gitDir: string; artifactDir: string; exchangeDir: string;
  firstTurn: string;                 // 7a's manifest text (task, inputs' citations, handoff), never content
  handoff?: string;                  // X10 replacement
  replacement: boolean;
}
export interface AttemptHandle {
  readonly attemptId: number; readonly jobId?: string;
  hold(o: { keepLease: boolean }): Promise<void>; release(): Promise<void>;
  stop(o: { handoff: 'model' | 'file' }): Promise<{ handoff?: string }>;   // X9
  reply(text: string): Promise<void>;                                     // an answer, or a resync report
  cancel(): Promise<void>;
  state(): 'running' | 'held' | 'waiting' | 'parked' | 'ended';
}
export interface AgentBackend {
  readonly kind: 'esa' | 'claude' | 'scripted';
  launch(spec: LaunchSpec): Promise<AttemptHandle>;
  live(): AttemptHandle[];
}
export type WorkerEvent = { attemptId: number; session: number; at: number } & (
  | { type: 'call'; tool: string; callId: string; input: unknown }
  | { type: 'result'; tool: string; callId: string; isError: boolean; durationMs?: number }
  | { type: 'text' | 'thinking'; delta: string }
  | { type: 'request'; purpose: 'worker' | 'summarize' | 'rewrite'; ms: number; usage?: unknown; conversationId?: string }
  | { type: 'session'; phase: 'start' | 'end'; conversationId?: string; how?: string }
  | { type: 'hold' | 'held' | 'released' }
  | { type: 'lease'; phase: 'waiting' | 'granted' | 'lost'; facts?: unknown }
  | { type: 'parked' | 'unparked'; callId: string }
  | { type: 'spilled'; path: string; lines: number });
```

### 2.2 ESA (`esa/*`)

```ts
export function esaOverrides(cfg: FleetConfig, p: Paths): ConfigOverrides;     // 1a: merged into step 1's buildEsaConfig
export function buildDelegate(i: { spec: LaunchSpec; profile: string; lease: LeaseHandle;
  onToolCall: PolicyHook; jobDir: string }): DelegateSpec;                     // 1b: kind 'code', worktree, commit false,
                                                                               // job_dir, result_tools, tools, system_append,
                                                                               // ro_binds [exchangeDir], rw_binds [artifactDir],
                                                                               // home_binds, max_questions, spill_dir artifactDir
export const RESULT_TOOLS: ResultTool[];                                       // fleet_handoff, fleet_escalate (DESIGN §10)
export class LeasePool extends EventEmitter<{ wanted: [string, Wanted[]]; waiting: [string, LeaseEvent]; lost: [string] }> {
  for(model: string): SharedLease; heldSince(model: string): number | null; close(): Promise<void> }
export class EsaBackend implements AgentBackend {
  constructor(d: { esa: Engine; leases: LeasePool; gate: PolicyGate; engine: TemplateEngine; store: Store;
    monitor: RouterMonitor; config: () => FleetConfig; paths: Paths; clock: Clock; emit: (e: WorkerEvent) => void }) }
export function endingToEvent(task: TaskId, r: JobResult): EngineEvent | null; // pure: the §4 Escalation map (1c)
export function askParentToGroups(input: unknown): { ok: true; question: string; groups: CitationGroup[] } | { ok: false; reason: string }; // G37
```

Ending map (`endingToEvent`, DESIGN §4 Escalation, X6): `result` + `fleet_handoff` → `handoff`; `result` + `fleet_escalate` → `escalate`; `no_result`, `session_cap`, `error/harness` → `attempt-failed` (`no_result`, `session_cap`, `harness`) with the ending's handoff; `error/router`, `error/auth` → `outage` (no attempt used) and the monitor told (`router` down, `auth` config error); `stop`, `cancel` → `null` (fleetd's own acts already moved the task).

### 2.3 Git (`git/*`)

```ts
export interface GitEnv { gitDir: string; workTree?: string; env: Record<string, string> }  // G43 env, never the worktree's .git file
export function git(e: GitEnv, args: string[], o?: { input?: string; okCodes?: number[] }): Promise<{ stdout: string; code: number }>;
export interface Worktrees {
  ensureSpec(specRoot: TaskId): Promise<{ worktree: string; branch: string; gitDir: string }>;   // fleet/spec/<id> from target
  ensureCard(cardRoot: TaskId): Promise<{ worktree: string; branch: string; gitDir: string }>;   // fleet/<root> from the spec head
  envFor(root: TaskId): GitEnv;
}
export interface Commits { commitGate(task: TaskRow): Promise<{ commit: string }> }          // G44 idempotent
export interface Snapshots {
  snapshot(attemptId: number, why: 'end' | 'park' | 'reset'): Promise<{ ref: string; tree: string; violations: string[] }>;
  snapshotAndReset(root: TaskId, to: 'last_gate' | string): Promise<void>;
  ownsRef(root: TaskId, ref: string): boolean;                                                 // under refs/fleet/<root>/, or 'gate'
  treeHash(root: TaskId): Promise<string>;                                                     // loop detector; incremental temp index
}
export function gitTreeView(e: GitEnv, rev: string): TreeView;                                  // 7a
export function projectAdd(o: { checkout: string; account: AccountName; source?: string; org?: string;
  paths: Paths; configDir: string }): Promise<{ key: ProjectKey; clone: string }>;              // 2a
```

### 2.4 Outbox (`store/effects.ts`, `templates/engine.ts`)

```ts
CREATE TABLE effects (id INTEGER PRIMARY KEY, root INTEGER, task INTEGER, op TEXT NOT NULL,
  state TEXT CHECK(state IN ('pending','done','failed')), tries INTEGER DEFAULT 0, error TEXT,
  created_at INTEGER, settled_at INTEGER);
export class EffectRepo { add(op: EffectOp, task?: TaskId, root?: TaskId): number; pending(): EffectRow[];
  settle(id: number, state: 'done' | 'failed', error?: string): void }
// TemplateEngine additions: resumeEffects(): Promise<void>; the effect's id is passed to the port as `key`.
```

Port idempotency (each re-issue after a crash must be harmless): `commitGate` returns the existing commit carrying `Fleet-Task: <id>` (G44); `snapshotAndReset` re-snapshots (a new seq) and resets again; `raiseIssue` dedupes on the effect id (an issue is one per pipeline and appends an `issue_events` row, so `issue_events` gains `effect`, unique); `writeArtifact` overwrites; `pollExternal` is a set; `stopTask` on an ended attempt is a no-op; `deliverAnswer` checks the question is still open; `cleanup` (new op, G46) is idempotent.

### 2.5 Egress and sandbox (`egress/*`, `sandbox/bwrap.ts`)

```ts
export class EgressProxy { constructor(d: { resolve?: (host: string) => Promise<string[]>; log: (r: Refusal) => void; clock: Clock });
  open(id: string, allow: string[] /* host:port */): Promise<{ socket: string; close(): Promise<string[] /* refused */> }> }
export interface LineSpec { cwd: string; ro: string[]; rw: string[]; homeBinds: { path: string; rw: boolean }[];
  masked: string[]; env: Record<string, string>; command: string[] }
export function scriptLine(s: LineSpec): string[];                                       // no network, no forwarder
export function netLine(s: LineSpec & { proxySocket: string; port: number }): string[];  // forwarder, HTTPS_PROXY/HTTP_PROXY
```

### 2.6 Runners (`runners/*`)

```ts
export interface RunSpec { task: TaskRow; name: string; line: 'script' | 'net'; cwd: string; command: string[];
  env?: Record<string, string>; allow?: string[]; lockfileOk?: string[] }
export interface RunResult { ok: boolean; code: number; report: string /* path */; trackedChanges: string[] }
export function run(s: RunSpec): Promise<RunResult>;                      // 6a: report under <state>/tasks/<task>/reports/
export interface Ecosystem { name: string; detect(wt: string): boolean; inputs: string[];
  resolve?(c: EcoCtx): string[]; fetch(c: EcoCtx): { argv: string[]; env: Record<string, string>; allow: string[] };
  build(c: EcoCtx): { argv: string[]; env: Record<string, string> } | null;
  policy(c: EcoCtx): Promise<PolicyFinding[]> /* git/URL deps, unlisted build scripts */ }
```

### 2.7 Watchers and scheduler

```ts
export class LoopDetector { constructor(c: LoopsConfig); feed(e: WorkerEvent, treeHash?: string): LoopTrigger | null }
export class ActiveTime { feed(e: WorkerEvent): void; ms(attemptId: number): number }
export interface SchedInput { now: number; ready: ReadyItem[]; running: RunningItem[]; models: ModelView[];
  wanted: Record<string, Wanted[]>; leaseHeldSince: Record<string, number | null>; paused: boolean;
  down: Set<string>; policy: PolicyConfig; accounts: Record<AccountName, WaitClass> }
export type Decision = { launch: TaskId[]; hold: { attempt: number; keepLease: boolean }[]; release: number[];
  waitMessages: { account: AccountName; root: TaskId; by: number; holder: AccountName | 'other' }[] };
export function plan(i: SchedInput): Decision;                             // 8a, pure
```

## 3. Sub-items

DESIGN sections in brackets are what each test rests on. Every test file is `test/<area>/<name>.test.ts` unless marked integration (`test/integration/*.int.test.ts`, run by the orchestrator: real pi, bwrap, git servers or tools).

### Item 0: step 1's carry-overs and the ESA vendor

**0a. ESA vendor and smoke.** Files: `scripts/vendor-esa.mjs`, `fleetd/package.json` (`esa:build`), `test/esa/vendor.test.ts`, `test/integration/esa-smoke.int.test.ts`. Depends on nothing.
- vendor copies `extensions/`, `assets/` too, and writes `node_modules/external-subagents/VENDORED.json` `{ commit, dirty, at }` from ESA's `git rev-parse HEAD` and `git status --porcelain`; it warns on a dirty tree (G36).
- vendor test: the files `dist/pi.js` and `dist/sandbox.js` resolve (`../extensions/esa.ts`, `../assets/forwarder.mjs`) exist.
- smoke (integration): `makeEngine` with a `FakeRouter` (via `RouterFake`), `sandbox.enabled: false`, `pi.bin` the owner's pi; `delegate({ kind: 'code', worktree, commit: false, job_dir, result_tools })` with a script that writes a file then calls `fleet_handoff`; ends `ended_by: result`, nothing committed, nothing written under the worktree's `.esa/` [§2a X5, X6].

**0b. Effects outbox.** Files: `src/store/effects.ts`, `src/store/schema.sql.ts` + `src/store/migrate.ts` (version 2: `effects`, `issue_events.effect`), `src/templates/engine.ts`, `test/store/effects.test.ts`, `test/templates/outbox.test.ts`. Depends on nothing (G45).
- an event whose plan queues `raise-issue` and `commit-gate { then }` writes two `effects` rows in the same transaction; a port that throws "process died" on the first call leaves both `pending` and the task states committed [§4 Outcomes; STEP-1-PLAN 4c note].
- a fresh `TemplateEngine` on the same store: `resumeEffects()` issues them in id order, once; the `commit-gate`'s `then` follow-up runs (`set-last-gate`, the walk); a second `resumeEffects()` issues nothing.
- the row is re-read by id at issue time (a row created earlier in the same plan exists after commit).
- a sync effect that throws is `failed` with its error and not retried; an async one escalates at fleetd as ruling 3 says, and its row is `failed`.

**0c. Swap rows from the first `loading` poll.** Files: `src/router/swaps.ts`, `src/router/monitor.ts`, `src/store/endpoints.ts`, `test/router/swaps.test.ts`. Depends on nothing.
- the first poll with a GPU `loading` opens a swap row (`ended_at` null; `openSwaps` lists it) [§5 Swap log]; the first poll with the new model ready and the GPU not loading ends it; `load_ms_ewma` updated.
- a restart with an open row continues it rather than opening a second; `setSwapAttempts(id, held, waiting)` replaces the JSON lists (the scheduler calls it).
- G23's no-`loading` case unchanged.

**0d. A delta cancels the stale QA pipeline.** Files: `src/templates/delta.ts`, `test/templates/delta.test.ts`. Depends on nothing.
- a delta accepted after a QA round cancels the spec's open `qa` child pipeline (its requeued task included, `stopTask` superseded) before the new cards spawn [§4 Revisions; G35's open note]; a delta with no QA pipeline open is unchanged.

**0e. `FleetPorts` and artifacts on disk.** Files: `src/ports/{fleet-ports,artifacts,issues}.ts`, `src/store/artifacts.ts`, `test/ports/{fleet-ports,artifacts}.test.ts`. Depends on nothing.
- `FleetPorts` with no sub-ports set behaves as `StepOnePorts` (run step 1's e2e `StepOnePorts` cases against it).
- artifacts (G47): `writeArtifact(task, name, v)` writes `<tasks>/<task>/artifacts/<name>.json` atomically and an `artifacts` row (bytes, sha256); `readArtifact` reads it back after a restart; names are `[a-z0-9-]+(\[\])?` (the `cards[]` form maps to `cards.json`); a path never leaves the task dir [§8 Storage, §4 Templates].

**0f. ESA asks (orchestrator).** Listed in BUILD-STATUS.md for the owner to raise (ruled 2026-10-20: this build does not edit ESA's repo) as a sixth round: **R17** (FakeRouter `/status` in the router's `status_report` shape, per-model `slots` settable to null; G27), **R18** (export `FORWARDER`, `mountOrder`/`maskMounts` or a forwarder-less `bwrapArgs`, and a session-file handoff for a job that is no longer running, e.g. `engine.fileHandoff(id)`), **R19** (a caller-supplied `ask_parent` schema, so `fleet_ask` carries fleetd's citation groups, or groups in ESA's own schema; and the 500-character cap stated). Doc only.

### Item 1: ESA, first half (X1–X7 with R1–R5, R8)

**1a. Engine config and the 401 path.** Files: `src/esa/config-extra.ts`, `src/router/esa-config.ts`, `src/router/monitor.ts`, `test/esa/config-extra.test.ts`, `test/router/monitor.test.ts` (extended). Depends on 0a.
- overrides add `pi.context_files: false` (G40), `yield.mode: 'never'` (G41), `policy.park_after_ms` 30000, `relay` from `policy.json` if set; ESA validates the merged config [§2a; §6 Minimal context].
- `monitor.reportJobError({ class, message })`: `auth` → `config_error auth` with the owner issue naming the key file, local launches stopped (`monitor.canLaunch()` false), no retry faster than the poll [§5 Endpoint outage; §8]; `router` → counts toward `down` like a failed poll; both clear on the next good poll.

**1b. The delegate spec and result tools.** Files: `src/esa/{delegate-spec,result-tools}.ts`, `test/esa/delegate-spec.test.ts`. Depends on 0a.
- `buildDelegate`: `kind 'code'`, `worktree`, `commit: false`, `job_dir` `<esa>/jobs/<task>-<attempt>` (absolute), `result_tools` = `RESULT_TOOLS`, `tools` = the type's pi tools, `system_append` = type prompt then its skills in declared order (stable first), `ro_binds` [exchange dir], `rw_binds` [artifact dir], `home_binds` from the type (`writable` → `rw`), `max_questions` from the type (default ESA's), `spill_dir` = artifact dir, `lease`, `onToolCall`; no `cwd`, `base`, `dep_dirs`, `on_busy` [§2a X4–X8, X12; §6 Sandboxes; §4 Bootstrap "passes no dep_dirs"].
- `RESULT_TOOLS` schemas: `fleet_handoff { outcome: done|blocked|gave-up, summary, next_steps?, review?: accept|changes, citations: groups }`, `fleet_escalate { reason, citations: groups }`, groups as `{ header, citations: [{ path, lines?: [[a,b]], seconds?, region?, note? }] }` [§10; §4a].
- a type with `network: true` never reaches here (step 1 rejects it); a profile not in `esa-profiles.json` throws naming it.

**1c. `EsaBackend`.** Files: `src/esa/{backend,events}.ts`, `src/backends/types.ts`, `test/esa/backend.test.ts` (a fake `Engine` exposing `delegate`, `hold`, `release`, `stop`, `reply`, `cancel`, `on('event'|'job')`), `test/integration/esa-backend.int.test.ts` (real engine, pi, FakeRouter). Depends on 1a, 1b, 1d, 0e, 2b.
- launch: one `delegate` per attempt; `sessions` row per `session_start` with `esa_job` [§3 attempt; §8].
- policy (X1): every `onToolCall` goes to `gate.check({ task, attempt, ctx }, call, { signal })` with `ctx` from the type and the paths; `allow` → `"allow"`, else `{ deny, reason }`; the signal aborting a held call withdraws its ask (R12); `ask_parent` input goes through `askParentToGroups` first (G37) [§6; §2a X1, R1].
- events (X2): `tool_call`/`tool_result` → `tool_calls` rows with the gate's verdict and `gate.recordResult` (the error streak); each as a `WorkerEvent` [§6 audit trail].
- endings: the `endingToEvent` table of §2.2, each a test; `outage` leaves `failed_attempts` unchanged [§4 Escalation]; an `auth` ending calls `monitor.reportJobError`.
- question: the job's `waiting_input` with an agent question (not `from: "harness"`) → engine `question` event; `ports.deliverAnswer` → `engine.reply(job, text)` and the task back to `running` [§6 Questions; X8].
- parked: a pending verdict past `park_after_ms` (`policy_parked`) is a `parked` worker event; the gate already parks the task.

**1d. `LeasePool`.** Files: `src/esa/leases.ts`, `test/esa/leases.test.ts` (FakeRouter lease API). Depends on 0a.
- one `SharedLease` per model, `requester` `fleetd`; `wanted` emitted with the router's `wanted_by` when another holder queues (`FakeRouter.queueLeaseFor`) [§5 Leases; X4]; `waiting` carries position and `ahead`; `heldSince` from the first `granted`; a job never yields by itself (R5).

### Item 2: git acts

**2a. Git runner and `fleet project add`.** Files: `src/git/{run,env,project-add}.ts`, `src/cli/fleet.ts`, `src/daemon/paths.ts`, `test/git/{run,project-add}.test.ts`, `test/helpers/git-repo.ts` (`scaf`). Depends on nothing.
- `git()` always passes `GIT_DIR` (and `GIT_WORK_TREE` when given), `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=<state>/gitconfig`, `GIT_TERMINAL_PROMPT=0`, `-c core.hooksPath=/dev/null -c core.fsmonitor=false`; a worktree whose `.git` file was rewritten to point elsewhere is ignored (assert by rewriting it) [§4 Commits "never relying on the worktree's .git file"; G43].
- **Reworked 2026-10-27 for the G133 ruling (git through fleetd, §2b); as built:** `fleet project add <checkout> --account <a> [--source local|GitHub --org <o>] [--socket <path>]` reads the owner's checkout with plain isolated git (`src/git/checkout.ts`: realpath G33, branch, object format, origin, the key), calls fleetd's `project_add` (acting, no envelope, the engineer account only), which creates the clone as itself (`src/git/project-create.ts`: `init --bare --template=`, 0700, `receive.denyNonFastforwards=true`) and writes `projects/<key>.json`; the CLI then adds remote `fleet` = `fleet::<key>` and, when the clone lacks the branch, pushes it through `git-remote-fleet` (`src/cli/git-remote-fleet.ts`, `bin/git-remote-fleet`) and fleetd's `git_stream` Upgrade (`src/git/stream.ts`, `assets/git-hooks/pre-receive`). Tests: `test/git/{run,checkout,project-create,stream}.test.ts`, `test/cli/{project-add,git-remote-fleet}.test.ts`. The seams are in BUILD-STATUS's 2a rework row.
- under `--state-dir`, fleetd's clones land in `<state-dir>/projects/` (G42); nothing is written to the owner's global git config.

**2b. Worktrees and branches.** Files: `src/git/worktrees.ts`, `test/git/worktrees.test.ts`. Depends on 2a.
- spec: branch `fleet/spec/<id>` from the target, worktree `<worktrees>/<key>/<root>`; card: branch `fleet/<root>` from the spec branch head when the card becomes ready, so it sees cards integrated before it; the implicit spec parent of a direct card works the same [§2 Work isolation; §4 Templates].
- the pipeline root records `worktree`, `branch` and the per-worktree git dir; `envFor(root)` comes from those records only; `ensure*` is idempotent (a crash after `worktree add` before the record repairs).

**2c. Gate commits, snapshots, rollback.** Files: `src/git/{commits,snapshots}.ts`, `src/store/snapshots.ts` (`impl`), `test/git/{commits,snapshots}.test.ts`, `test/store/snapshots.test.ts`. Depends on 2b.
- commitGate: a temp index from the branch head, `git add -A`, the `.gitignore` check, `write-tree`, `commit-tree -p <head>`, `update-ref <branch> <new> <old>`; the message from the task record (spec, card, node, task ids, the judge's notes) with trailers `Fleet-Task`, `Fleet-Root`, `Fleet-Gate`; re-issued, it returns the same commit (G44) [§4 Commits and snapshots].
- snapshot: `refs/fleet/<root>/<task>/<attempt>/<seq>`, seq counting per attempt, a repeated park never collides; a `.gitignore` changed since `last_gate_commit` (or the branch start) is restored from it into the temp index before `git add -A` and recorded in `attempts.policy_violations`; the tree is the `snapshots.tree` [§4; §6].
- snapshotAndReset: snapshot, then the worktree reset to the last gate commit or the given ref; `ownsRef` true only under `refs/fleet/<root>/` or `gate` [§4 Revisions; §10 rollback_to].
- treeHash: incremental temp index per worktree, respects `.gitignore`, unchanged after a no-op edit [§4 Loop detection].

### Item 3: egress proxy and forwarder (D-P6)

**3a. CONNECT proxy.** Files: `src/egress/{proxy,allowlist}.ts`, `test/egress/proxy.test.ts`. Depends on nothing (G48).
- `open(id, allow)` listens on `<run>/egress/<id>.sock` (dir 0700); `CONNECT host:443` to an allowed host tunnels bytes both ways without reading them (a fake upstream echoes; assert TLS-shaped bytes pass unmodified) [§6 Sandboxes "never terminates TLS"].
- refused: a host not listed, another port, an IP literal, a name that resolves to loopback, link-local or a private range, any non-CONNECT request (403); each refusal logged once per host per sandbox and returned by `close()` [§4 Bootstrap Egress; §6 "logs every host it refuses"].

**3b. Forwarder and fleetd's bwrap lines.** Files: `fleetd/assets/forwarder.mjs`, `src/sandbox/bwrap.ts`, `test/sandbox/bwrap.test.ts` (argv), `test/integration/sandbox.int.test.ts`. Depends on 3a.
- argv: `--die-with-parent --unshare-all`, `/` ro, `--dev /dev --proc /proc`, tmpfs `/tmp`, `/run` and HOME, home binds, ro then rw binds by depth, masks (`<config dir>`, `~/logins`, the socket dir) last, `--clearenv` and the given env only; `netLine` adds the proxy socket bind and `node <forwarder> <port> <socket> --`, `HTTPS_PROXY`/`HTTP_PROXY` to `http://127.0.0.1:<port>`, no `NO_PROXY` [§6 Sandboxes; §4 Bootstrap Egress].
- integration: in `scriptLine` a TCP connect to any host fails; in `netLine` an allowed fake host is reached through the proxy and a refused one is logged; masked paths are empty; the bare clone bound ro refuses `git update-ref` [§13 Sandbox].

### Item 4: the Anthropic half — WAITING

Waits on the owner's `claude setup-token` and the A-S1–A-S8 checks (§15). Not planned into sub-items; its seams are §1 "Anthropic seams" and §2.1. When it starts: re-check §13's `claude -p` facts on the installed version, then the bubblewrap line (3b's `netLine`), the launch line (§11a), `fleet token set` and the token files, the control-protocol host, the stream-json reader, stop and re-run, and the mod's agent role (STEP-4-PLAN keeps a stub entry for it).

### Item 5: ESA, second half (X8–X12 with R6, R7, R9, R11, R12, R14–R16)

**5a. Questions, stop and replacement.** Files: `src/esa/{questions,replace,handoff-file}.ts`, `test/esa/{questions,replace}.test.ts`, `test/integration/esa-replace.int.test.ts`. Depends on 1c.
- `askParentToGroups` (G37): `[{ path, lines: "12-40" }]` → one group headed "The question is about" with `lines: [[12,40]]`; a malformed range → deny naming it; then the gate's normal validation; `max_questions` from the type; a permission ask uses none of it [§2a X8; §4a].
- harness question (`from: "harness"`, R15): fleetd replies `cancel`; the attempt fails `harness` and is retried under `max_attempts` (G39) [§4 Escalation].
- stop (X9, R6): `handoff: 'model'` for a running job on a resident model, `'file'` for a held or waiting one (so a stop never swaps a model in); the handoff is stored on the attempt [§5 Paused; §4 Loop detection].
- replacement (X10): an attempt whose job ended `router`/`auth`, or that was running when fleetd stopped, is relaunched with `handoff` and `replacement: true`, no attempt used; after a restart the handoff comes from the job's transcripts (G59); a recorded approval allows one matching call through `takeReplacement` [§6 Replacement; §11a].

**5b. Event recorder.** Files: `src/esa/events.ts` (extended), `src/store/manifests.ts`, `test/esa/events.test.ts`. Depends on 1c.
- `session_start` → a `sessions` row with `conversation_id`; a relay is a new session, new id, same attempt (X11) [§5 Conversation id].
- hold, held, released, lease waiting/granted and policy parked/verdict times are written to an attempt time ledger used by 7c and the swap log (R7) [§5].
- `spilled` → an `artifacts` row for the saved file; `spill_overflow` recorded; `summarized` recorded on the attempt, and its requests never feed the loop detector's text (R14) [§7; X12].
- R9, R12, R16 are asserted end to end in the integration file (the router reads use the file key; an abort withdraws the ask; a worktree's `.esa/config.json` changes nothing).

### Item 6: runners

**6a. Script-run framework.** Files: `src/runners/run.ts`, `test/runners/run.test.ts`, `test/integration/runners.int.test.ts`. Depends on 3b, 2b.
- a run executes in `scriptLine` (or `netLine` with an allowlist) over the given worktree, its output to `<tasks>/<task>/reports/<name>-<n>.log`; a non-zero exit is `ok: false` [§11a; §6 Script runs].
- afterwards `git status --porcelain` with fleetd's env: a tracked change other than a listed lockfile fails the run and is named [§4 Bootstrap "Script runs change no tracked file"].
- runs touching one spec worktree are serialized by a per-spec mutex [§4 Integrate "one integrate at a time per spec"].

**6b. Bootstrap and resync.** Files: `src/runners/bootstrap/*.ts`, `test/runners/bootstrap/{index,policy,toolchain,resync,npm,pnpm,cargo,uv,pip}.test.ts` (fake tool binaries that record argv and env), `test/integration/bootstrap-uv.int.test.ts`. Depends on 6a, 3a, 1c. The shared `eco.ts` and the npm driver are Claude's; pnpm, cargo, uv, pip drivers are `impl` from stubs (§5).
- per ecosystem, fetch and build argv/env exactly as DESIGN §4 Bootstrap lists them (npm `--package-lock-only --ignore-scripts --allow-git=none`, `npm ci --ignore-scripts --allow-git=none`, `npm rebuild`, `--nodedir=/usr`; pnpm `fetch` then `install --offline --frozen-lockfile`; cargo `fetch` then `build --offline`; uv `lock --no-build`, `sync --frozen --no-build`, sdists into a find-links dir by fleetd with the lock's hashes, then `--offline --find-links`; pip `--only-binary=:all:`); caches under `<pkg>/<key>/<eco>` writable only in the fetch; `UV_PYTHON_DOWNLOADS=never`, `RUSTUP_AUTO_INSTALL=0`, no corepack; fleetd's flags and environment set the policy, never the repo's files (a planted `.npmrc` registry is not used: assert on argv/env) [§4 Bootstrap; G49].
- policy before every fetch: git or URL dependencies refused, the minimum release age passed as each tool's flag, build scripts only for `merge.json build_scripts`; anything else is an ask before the fetch (G50), to the owner on the second person's projects [§4 Bootstrap "Policy comes from fleetd"; §3 Accounts].
- toolchain: `.python-version`, `rust-toolchain.toml`, `packageManager`, `.nvmrc` naming a toolchain the fleet lacks → the bootstrap fails with an owner issue [§4 Toolchains].
- a failing bootstrap of a card worktree fails the pipeline root before any attempt; of the spec worktree, the integrate [§4].
- resync (G51): a write to an input seen in the events → hold with `keepLease`, resync (resolve, policy, fetch, build), release; a failure or an ask → the worker's next message; resync time is hold time [§4 Resync].
- integration: uv's offline sdist build from a find-links dir (the step 0 check, recorded in SPIKE.md).

**6c. Pre-judge and integrate.** Files: `src/runners/{test-run,integrate}.ts`, `test/runners/{test-run,integrate}.test.ts`. Depends on 6a, 2c, 7a, 6b.
- pre-judge (`script:test`): `merge.json unit_test` in the card worktree offline; red → `script { ok: false, report }` with the report in the artifact dir; green → ok [§4 Outcomes and gates].
- integrate recovery first: `MERGE_HEAD` → `merge --abort`; dirty → `reset --hard` to the spec head; then `merge --no-commit` of the card branch, resync if an input changed, unit tests, commit if clean, else abort [§4 Integrate].
- conflict: `git merge` of the spec branch into the losing card's worktree, markers left; `script { ok: false, conflict }` with one group per file citing the marker ranges, and the winning card's text and diff as one-off exchange files; the later integrate commits the resolved tree with both parents (`commit-tree -p <card head> -p <spec head>`) [§4 Integrate].
- a clean merge with red unit tests sends the report instead; a successful integrate closes the card pipeline (engine, step 1).

**6d. Land, merge, external checks, cleanup.** Files: `src/runners/{land,merge,external,cleanup}.ts`, `test/runners/{land,merge,external,cleanup}.test.ts`. Depends on 6a, 2c, 0b.
- land `build`: the build command offline in the spec worktree, output `build-ref` in the artifact dir; land `pr`: push the spec branch to the forge remote with a credential helper reading `accounts/<name>.github`, `gh pr create|edit` with `GH_TOKEN`; tested against a local bare "forge" and a fake `gh` on PATH; no token file → the land fails with an owner issue (the real token is step 7) [§4 Land; §2b GitHub].
- merge: the ancestor check, target taken into the spec branch on a move and QA run again, a conflict there → `target-conflict` direct escalation to the project judge; `build`: `update-ref refs/heads/<target> <spec head> <old head>` in the clone and a `ff` wake queued for the account (STEP-4-PLAN G68); `pr`: `gh pr merge`; a PR merged on the forge (polled) counts as the approval [§4 Merge].
- `external:ci`: `gh pr checks` polled on a timer, answered with the `external` event; the node accrues no active time [§4 Templates; §3].
- cleanup (G46): on close, worktree removed (`--force`), branch deleted, `refs/fleet/<root>/*` pruned, workers' config dirs and the ESA job dirs removed; artifact dirs after `retention_days`; stale pipelines marked, an issue, then cancelled; a pipeline waiting on a person is never stale; idempotent and re-run at startup for closed pipelines with leftovers [§4 Cleanup].

### Item 7: citations and exchange dirs, loop detection, active time

**7a. Git-backed TreeView, exchange dirs, first turns.** Files: `src/git/tree-view.ts` (`impl`), `src/exchange/{dirs,first-turn}.ts`, `src/main.ts` (the gate's `tree` dep), `test/git/tree-view.test.ts`, `test/exchange/*.test.ts`. Depends on 2c, 0e.
- `gitTreeView(env, rev)`: `lineCount` and `blob` from `git cat-file --batch` at `rev`, `null` for absent or binary; `blobAt(rev, path)`; run step 1's `test/policy/citations.test.ts` cases against it as well as the fs helper [§4a].
- at every result-tool call the gate's `tree` is the tree fleetd writes at that call (write-tree, no ref), so `rev` is pinned to it [§4a Out]; `NO_TREE` is gone.
- exchange dir per session (`<tasks>/<task>/exchange/<attempt>-<session>/`), mounted ro; an artifact-dir citation of the sender is copied there for the receiver and cited at its exchange path [§4a].
- first turn: the task, then the manifest of the node's declared inputs (`engine.inputs`, `readArtifact`), the latest handoff, the worktree path; never file content; recorded in `manifests` [§4a In; §6 Minimal context; §7].

**7b. Loop detection.** Files: `src/watch/loops.ts` (`impl`, pure), `src/esa/backend.ts` (wiring), `test/watch/loops.test.ts`. Depends on 5b, 2c, 5a.
- a sequence of 1..k calls repeated r times with the tree hash unchanged trips; re-running tests after a real edit does not; the same tool error N times is the gate's streak (unchanged); thinking or output past `ngram.min_output_tokens` with repetition above the threshold trips; no new artifact or diff over `no_progress_ms` of active time trips (G53) [§4 Loop detection; `loops.json`].
- a trip sets the attempt's `stopping` (every call but `fleet_handoff` denied), stops the job with `handoff: 'model'`, and fails the attempt `loop` [§4].

**7c. Active time.** Files: `src/watch/active-time.ts` (`impl`), `test/watch/active-time.test.ts`. Depends on 5b.
- active = model request time (all purposes) + tool run time; lease waits, swaps, holds, parks and pending verdicts add nothing (G52) [§4 Escalation; §5].
- past the task's `budget.active_ms` (the type's `active_ms`, else `policy.json`) the attempt fails `active-time`; `attempts.active_ms` written at the end.

### Item 8: the scheduler

**8a. Planner (pure).** Files: `src/scheduler/plan.ts`, `test/scheduler/plan.test.ts` (table-driven, kept under ~300 lines per file; split by rule). Depends on nothing but §2.7's types.
- ordering: within a wait class the model with the most ready work, then priority, then age; within a model priority then age [§5 Ordering].
- switching: when the current model has no in-flight or ready work, or another model's oldest ready work waited `swap_quantum`; prefer the most recently active conversations on a swap back [§5].
- wait classes: urgent first until patient work reaches its max wait, then the reverse until drained or urgent reaches its own; same-model patient attempts capped at `max_parallel` minus urgent running [§5 Wait classes].
- limits: `max_parallel` and `max_total` (parked included); `slots` null with no override → no launch on that model [§5 Per-model limits].
- yield (D-P2): another client's `wanted_by` and our lease held ≥ `yield_min_hold` → hold that model's jobs (`keepLease: false`), then release them all [§5 Leases].
- paused → no launches and every local job held without its lease; down endpoint → no launches there [§5 Paused, Outage].
- wait messages carry a "by" time (G58) [§5].

**8b. Scheduler loop.** Files: `src/scheduler/{loop,wait-messages}.ts`, `src/socket/handlers/{pause,resume,stop}.ts`, `test/scheduler/loop.test.ts` (fake backends, `FakeClock`). Depends on 8a, 1c, 1d, 5a, 7c, 0c.
- a tick on any event (ready, attempt end, monitor change, lease event, timer): `engine.promote()`, `monitor.refresh()` before a launch decision, then per launch `await engine.prepareClaim(task)` when the task waits on a steering choice, `claim`, `attempts.start` with the resolved endpoint, model, account and defs, `backend.launch` [§5; §3 "The attempt record carries the resolved endpoint"].
- holds and releases through the handles; a task cancelled while held is stopped, not released [§5].
- the swap log's `held`/`waiting` filled through 0c's setter [§5 Swap log].
- outage: launches stop; on recovery, attempts that ended `router`/`auth` are replaced from their handoffs [§5 Endpoint outage].
- `pause` holds everything (no lease), `resume` releases, `stop` stops launches and stops each job (`model` or `file`, R6); the calls answer instead of 501 [§5 Paused; §9 commands].
- startup: after `resumeEffects()`, replacements for attempts that were running (G59), then normal ticks [§11a].
- Anthropic-typed ready tasks: launched by `ScriptedBackend` only under `--dev`; else left `ready` with the reason (G54).

**8c. `result`, `guide`, `gc`.** Files: `src/socket/handlers/{result,guide,gc}.ts`, `test/socket/handlers-step2.test.ts`. Depends on 6d, 0e. Fan-out like step 1's 6c: Claude writes `common.ts` additions and `result.ts` as the exemplar.
- `result { task }` (G57) for the pipeline's account (or the engineer); `guide { pipeline, text }` (G56); `gc` runs 6d's cleanup and stale passes now and reports counts [§9; §10; §4 Cleanup].

### Item 9: templates and the exit run

**9a. Templates and agent types as data.** Files: `config.example/templates/{spec,software,qa}.json`, `config.example/agents/{fact-gatherer,spec-writer,card-writer,judge,fable,haiku,test-writer,implementer,reviewer,fixer,triage,qa-runner}.json`, `config.example/prompts/*.md` (short starting prompts), `test/fixtures/config/stack/` (a copy), `test/templates/stack.test.ts`. Depends on nothing (G55).
- `software` is DESIGN §4's sketch node for node; `spec` is draft → approve (user) → decompose → check-cards → spawn software → join → land → spawn qa → join → triage/new cards under `rounds.qa` → merge approval (user) → merge; `qa` is external:ci or build, then the QA run out `defects` [§4 The software stack].
- each validates with step 1's validator (4a) and loads through the registry; local types name profiles in `esa-profiles.json`'s example; Anthropic types name models [§12].

**9b. Wiring, `ScriptedBackend`, the exit run.** Files: `src/main.ts`, `src/backends/scripted.ts`, delete `src/templates/step1-ports.ts` and its block in `test/daemon/e2e.test.ts`, `test/e2e/exit-run.int.test.ts`, `test/live/exit-run.live.test.ts`. Depends on everything above.
- main: `FleetPorts` with every sub-port, the gate's git `tree`, `LeasePool`, `EsaBackend`, `ScriptedBackend` (dev only), the egress proxy, the scheduler, cleanup at startup, `resumeEffects()` before the scheduler; shutdown stops the scheduler, then jobs with handoffs (`/fleet stop`'s path), then the rest in reverse [§11a; §5 Paused].
- `ScriptedBackend` (G54): answers an Anthropic-typed node from `<config>/scripted/<type>.json`: `facts` ends with a handoff citing the hand-written fact sheet file; `judge-tests` returns `fleet_verdict`s in order.
- exit run (integration, G60): a scratch repo with a tiny module and a `node --test` unit test; a dev fleetd on temp dirs; `fleet project add`, then the test writes `projects/<key>.merge.json` with `target: main`, `unit_test: "node --test"`, `ecosystems: []`, `inputs: []`, `land: build`, `approval: report` (no ecosystem, so the bootstrap fetches nothing and needs no fleet npm); `create_task { template: software, input: <card> }`; facts (scripted, the hand-written sheet); tests by the local test-writer through real pi against FakeRouter's scripted turns (writes a test file, `fleet_handoff`); judge-tests' fixed verdicts `[send-back to tests, accept]`; asserts: two tests attempts, rounds.test 1, a gate commit on `fleet/<root>` holding the test file with fleetd's trailers, snapshots under `refs/fleet/<root>/`, no `.esa/` in the worktree; then `cancel` and cleanup asserted [§16 step 2 exit].
- live variant: the same with llama-router and the Flash-Next `test-writer`; skipped unless `FLEET_LIVE_ROUTER=1`; **waits on the owner's router key**; reads the router only through leases (CLAUDE.md: no casual swaps).

## 4. Dependency graph and parallel groups

Edges (a ← b means a needs b):

```
1a ← 0a          1b ← 0a          1d ← 0a          2b ← 2a          3b ← 3a
1c ← 1a 1b 1d 0e 2b                 2c ← 2b          6a ← 3b 2b
5a ← 1c          5b ← 1c          7a ← 2c 0e       6b ← 6a 3a 1c    6d ← 6a 2c 0b
6c ← 6a 2c 7a 6b                  7b ← 5b 2c 5a    7c ← 5b          8c ← 6d 0e
8b ← 8a 1c 1d 5a 7c 0c            9b ← all of the above, 9a
no dependants: 0d, 0f
```

- **P0 (now, in parallel):** 0a, 0b, 0c, 0d, 0e, 0f, 2a, 3a, 9a; 8a's tests (8a has no code deps).
- **P1:** 1a, 1b, 1d (after 0a); 2b (after 2a); 3b (after 3a).
- **P2:** 1c (after 1a, 1b, 1d, 0e, 2b); 2c (after 2b); 6a (after 3b, 2b).
- **P3:** 5a, 5b (after 1c); 7a (after 2c, 0e); 6b (after 6a, 3a, 1c); 6d (after 6a, 2c, 0b).
- **P4:** 6c (after 6a, 2c, 7a, 6b); 7b (after 5b, 2c, 5a); 7c (after 5b); 8c (after 6d, 0e).
- **P5:** 8b (after 8a, 1c, 1d, 5a, 7c, 0c). **P6:** 9b.
- Files that two groups touch: `src/esa/backend.ts` (1c, then 7b's wiring), `src/esa/events.ts` (1c, then 5b), `src/main.ts` (7a's tree dep, then 9b), `src/router/monitor.ts` (0c, then 1a): sequence those pairs, never run them in parallel. The orchestrator commits by path.

## 5. Who does each sub-item

Local models fit a sub-item whose failing tests exist, that touches one or two files with fully typed inputs (§2), and whose context stays under ~40k tokens. Their sandbox hides HOME, so `pi`, `claude`, `bwrap` with a real network test, and fake-forge `gh` runs are the orchestrator's. Security-sensitive or design-heavy work is Claude's.

| Sub-item | Test-writer | Implementer | Why |
|---|---|---|---|
| 0a vendor + smoke | Claude | orchestrator | small; the smoke needs real pi |
| 0b outbox | Claude | Claude | engine core, transactions |
| 0c swap rows | Claude | `implement` | small, typed, tests exist |
| 0d stale QA | Claude | Claude | 4d's code |
| 0e FleetPorts, artifacts | Claude | Claude (skeleton), `implement` (artifacts port, repo) | composition is design; the port is mechanical |
| 1a config, 401 path | Claude | `implement` | small once the overrides are listed |
| 1b delegate spec | Claude | `implement` | a pure mapping from §2.2 |
| 1c EsaBackend | Claude | Claude | async jobs, policy hook, endings |
| 1d LeasePool | Claude | `implement` | thin over `SharedLease` |
| 2a git env, project add | Claude | Claude | security env, filesystem modes |
| 2b worktrees | Claude | Claude | git semantics, recovery |
| 2c commits, snapshots | Claude | Claude; `implement` for `store/snapshots.ts` | the `.gitignore` check is security; the repo is SQL |
| 3a proxy | Claude | Claude | security |
| 3b bwrap lines | Claude | Claude | security; integration run by the orchestrator |
| 5a questions, stop, replace | Claude | Claude | restart semantics |
| 5b recorder | Claude | `implement` | table-driven event → row |
| 6a runner framework | Claude | Claude | processes, sandbox, recovery |
| 6b bootstrap | Claude | Claude (`eco.ts`, npm, policy, resync); `implement` (pnpm, cargo, uv, pip drivers from stubs, one job per 2 drivers) | fan-out with a shared interface and the npm exemplar |
| 6c integrate | Claude | Claude | git recovery, conflict lists |
| 6d land, merge, cleanup | Claude | Claude | destructive git, forge |
| 7a TreeView, exchange | Claude | `implement` (tree-view, dirs), Claude (gate wiring) | the view is well specified |
| 7b loops | Claude | `implement` (detector), Claude (wiring) | pure detector from tables |
| 7c active time | Claude | `implement` | pure ledger |
| 8a planner | Claude | Claude | the design-heavy rules; split test files by rule to keep each small |
| 8b loop | Claude | Claude | async orchestration |
| 8c handlers | Claude | `implement` (guide, gc from stubs beside Claude's `result.ts`) | the 6c fan-out pattern |
| 9a templates | `scaffold` (JSON from §4's sketch) | Claude review | mechanical data |
| 9b wiring, exit run | Claude | Claude | everything meets |

Profiles: `scaffold` = Flash-Next (one slot, slow to swap in), `implement` = Qwen3.8-27B (two slots). Batch `implement` jobs per group (P1: 1a, 1b, 1d together; P3/P4: 5b, 7a, 7b, 7c; 6b's drivers), and `scaffold` jobs together (2a's git helper, 9a).

## 6. Gaps where DESIGN.md is silent (proposed defaults; building continues on the default)

- **G36. Vendoring ESA.** Proposed: `vendor-esa.mjs` also copies `extensions/` and `assets/` and writes `VENDORED.json { commit, dirty, at }`; a dirty ESA tree is vendored with a warning, and step 2 is built against a recorded commit (today 0475dfa plus whatever ESA commits next). The step's final review checks `dirty: false`.
- **G37. `fleet_ask` on a local worker.** ESA's `ask_parent` takes flat citations (`{ path, lines: "a-b" }`, ≤20) and a question ≤500 characters. Proposed: fleetd maps them to one group headed "The question is about", parses `"a-b"` (or `"a"`) into `[[a,b]]`, denies a malformed one with a reason, then validates as any group; raise R19 so ESA takes fleetd's schema. Until then a local worker's question carries one header, not its own.
- **G38. Forwarder and fleetd's line.** Proposed: copy `assets/forwarder.mjs` into `fleetd/assets/` (BUILD-PLAN item 3 allows it) and build fleetd's own bwrap argv mirroring `bwrapArgs`' flags; raise R18 so ESA exports `FORWARDER` and its mount ordering and masks, and fleetd's line then reuses them. A test pins fleetd's argv against ESA's for the same spec, so a divergence shows.
- **G39. A harness that will not start (R15).** Proposed: fleetd replies `cancel` to a `from: "harness"` question, and the attempt fails `harness`, retried under `max_attempts`, escalating as attempts exhausted; no person is asked directly.
- **G40. Context files.** Proposed: `pi.context_files: false` in fleetd's engine config: a worker can write `AGENTS.md`/`CLAUDE.md` in its worktree (executable config, §4), and §6 Minimal context gives local workers only the type's prompt and skills.
- **G41. Yield and park.** Proposed: `yield.mode: "never"` (fleetd yields itself, D-P2), `policy.park_after_ms` ESA's 30 s, `defaults.max_sessions` ESA's 6 (the session cap is an attempt failure).
- **G42. Dev clones and project keys.** Proposed: `paths.projects` is `<state-dir>/projects` when `--state-dir` is given, else `~/projects`; `fleet project add` takes `--state-dir` and `--config-dir`; the key is `--source`/`--org`, else from `origin` (`GitHub/<org>/<repo>`), else `local/<user>/<repo>`.
- **G43. fleetd's git environment.** Proposed: every git fleetd runs gets `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=<state>/gitconfig` (user `fleetd`, `core.hooksPath=/dev/null`), `GIT_TERMINAL_PROMPT=0`, `core.fsmonitor=false`, explicit `GIT_DIR`/`GIT_WORK_TREE`, so neither the owner's config nor a repo's hooks run in fleetd's acts. Commits are authored `fleetd`; who decided is in the trailers.
- **G44. Gate-commit idempotency.** Proposed: trailers `Fleet-Task: <id>`, `Fleet-Root: <id>`, `Fleet-Gate: <node>`; `commitGate` first looks for a commit since `last_gate_commit` on the branch with that `Fleet-Task` and returns it.
- **G45. The outbox.** Proposed: §2.4's table; ops stored verbatim (they are JSON), rows re-read by id at issue; pending rows re-issued at start, before the scheduler; sync effects settle in a small transaction after the call; no retry loop for a failed sync effect (it is logged and `failed`).
- **G46. Cleanup's trigger.** Proposed: the engine's `close` op also queues a `cleanup { root }` effect (outbox-recorded), so a crash between closing and cleaning re-runs it.
- **G47. Artifacts on disk.** Proposed: `<tasks>/<task>/artifacts/<name>.json` for JSON artifacts (`cards[]` → `cards.json`), the file artifacts beside them, an `artifacts` row each; step 1's in-memory map retires with `StepOnePorts`.
- **G48. Proxy rules.** Proposed: CONNECT only; exact `host:port` allowlist (443 unless listed); IP literals refused; names resolved by fleetd and a loopback, link-local or private answer refused (rebinding); plain proxy requests 403; refusals logged per sandbox.
- **G49. Registry allowlists.** Proposed: npm and pnpm `registry.npmjs.org:443`; cargo `index.crates.io:443`, `static.crates.io:443`; uv and pip `pypi.org:443`, `files.pythonhosted.org:443`; plus `merge.json network_exceptions` hosts for that package's networked build; the Anthropic line's list is A-S4's.
- **G50. A bootstrap ask.** Proposed: a policy finding before a fetch is an ask on the root task with tool `bootstrap:fetch` and input `{ ecosystem, packages, findings }`, through the gate's ask path (pane, `/fleet approve`), scopes `once` and `task` only (no type grant for packages); on the second person's projects routed to the engineer.
- **G51. Seeing an input change.** Proposed: a file-tool call whose resolved path is a `merge.json inputs` entry, or, after any Bash result, an input whose size, mtime or hash changed; the hold is `keepLease`; the resync report path goes to the worker as its next message.
- **G52. What active time counts.** Proposed: proxy request durations of every purpose (the summarizer serves the task) plus `tool_result.duration_ms`; nothing during lease waits, holds, parks or pending verdicts. 7c's integration test confirms that ESA's `duration_ms` excludes the verdict wait.
- **G53. Loop-detector inputs.** Proposed: a call's identity is the tool plus its input as stable JSON (keys sorted, string ends trimmed); the tree hash is recomputed after `write`, `edit` and `bash` results; the n-gram window reads `text` and `thinking` only.
- **G54. Anthropic-typed nodes before item 4.** Proposed: `ScriptedBackend`, dev only (refused without `--dev`), answers from `<config>/scripted/<type>.json` (outcomes or verdicts in order, a file to cite); without it such nodes stay `ready` with the reason "Anthropic agents are not built yet", shown in `status`.
- **G55. Where the templates live.** Proposed: `config.example/templates/` and `config.example/agents/` (with short prompts) land in step 2; the rest of `config.example/` is step 7's.
- **G56. `guide` without a guidance node.** Proposed: records the note on the pipeline root and creates a guidance check only where the template has one (none of `spec`, `software`, `qa` does); the note is listed in the merge report.
- **G57. `result`'s shape.** Proposed: state history, the last 20 tool calls, the latest handoff, the artifacts index (names, sizes, paths), and up to 64 KiB of a named artifact on request; for the pipeline's account, or the engineer.
- **G58. "By" times.** Proposed: a held job's bound is its in-flight request's elapsed time plus the p95 request duration from observations, plus the target model's `load_ms_ewma`; one `wait` issue per top-level pipeline, updated.
- **G59. A replacement after a restart.** Proposed: for each attempt `running` at startup, the handoff is built from the ESA job's transcripts (`job.json`'s `transcripts`) with ESA's `buildFallbackHandoff`, imported by `file:` URL from the vendored `dist/handoff.js` until R18 gives an export; then a delegate with `handoff`, no attempt used.
- **G60. The exit run's cut.** Proposed: the real `software` template up to judge-tests' gate commit, with verdicts `[send-back to tests, accept]`, then a cancel and cleanup; implement onward belongs to step 3 and step 8.
