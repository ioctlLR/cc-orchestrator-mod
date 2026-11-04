# Step 2 plan: agents and git (the parts that need nothing from the owner)

Agent-only document (no human section, per `~/.claude/user-memory/project-docs-format.md`). The owner's view of progress is BUILD-STATUS.md.
What changed: 2026-11-04 13:30 -06:00: item 4 built; G460–G470 added during its reviews, and the 4i line note amended. 2026-11-04 08:35 -06:00: item 4 (the Anthropic half) planned into sub-items 4a–4l (§3 Item 4, §2.8, §4, §5, gaps G432–G459), after the A-S checks passed (SPIKE.md §14). Created 2026-10-20 11:52 -05:00 by the step 2 planning subagent.

## Orchestrator digest

Scope: BUILD-PLAN step 2, items 1–3 and 5–9, plus step 1's carry-overs (item 0); all built by 2026-11-02. Item 4 (the Anthropic half) is planned 2026-11-04 as 4a–4l (§3 Item 4; graph in §4, who in §5, gaps G432–G459): 4a, 4b, 4c, 4d, 4f, 4g, 4j start at once; 4e → 4h → 4i → 4k → 4l; one owner step (O1, the dev account and its token) before 4l. Process: BUILD-STATUS "Agent detail" exactly (test-writer → test review → implementer → review → final review → commits by path; 3 tries, then Fable). Vocabulary: DESIGN §0. Gaps: §6, G36–G60.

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
Critical path: 0a → 1b → 1c → 5b → 7c → 8b → 9b. Start 8a's tests and 6b's ecosystem tests early. Item 4's graph and groups (Q0–Q5) are in §4, not drawn here.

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
| 4a | `netLine` secret env through bwrap `--args <fd>`; the sandboxed spawn | C / C |
| 4b | stream-json frames → `WorkerEvent`s, usage, rate limits, retries, the outcome (pure) | C / impl |
| 4c | the fake `claude` (stream-json + control protocol) for every unit test | C / C |
| 4d | G61: `mcp__fleet__<name>` → `<name>` at the gate's entry and in the classifier | C / C |
| 4e | control-protocol host: `initialize`, `hook_callback` → gate → answer, turns with priority, `interrupt`, hold | C / C |
| 4f | tokens: read at launch, status and expiry, socket `token` handler, `config.example/accounts/` | C / impl (handler) |
| 4g | usage windows, server utilization, pacing delay, levers (slow, steer, cap) (pure) | C / impl |
| 4h | `ClaudeBackend`: the §11a line, launch, init checks, outcomes, stop, loops, transcript handoff | C / C |
| 4i | the Haiku one-shot (DESIGN §7) for step 3's chooser, judges' digests and the digest step | C / C |
| 4j | mod `agent` role: `fleet_*` stubs, `fleet_git_*`, the `tool.check`/`tool.call` pattern; `mod-warden/` retired | C / C |
| 4k | wiring: `wire.ts`, the scheduler's per-account backend choice, restart replacements, G54's message gone | C / C |
| 4l | integration (bwrap + fake `claude`) and live (`FLEET_LIVE_ANTHROPIC=1`) runs, evidence layout (G431) | C / orchestrator |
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

**Needs the owner (not on this step's build path):** the router key (step 1's 7c, and 9b's live exit run with Flash-Next; the scripted exit run needs nothing); for item 4 only O1 (§3 Item 4: `accounts/owner.json` in the dev config dir and `fleet token set owner` from the spike token file, by stdin), before 4l; the `fleet` user (bare clones as `fleet`, the push and gc check, step 7); GitHub tokens (a real `pr` land, step 7). Later lines: `fleet deploy` decides how the bins run (step 7); the `token` call stays 501 until 4f/4k (the `fleet token set` CLI is built and needs no socket).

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
    backends/   types.ts (AgentBackend) scripted.ts
    anthropic/  frames.ts stream.ts control.ts launch.ts backend.ts handoff.ts token.ts usage.ts haiku.ts   (item 4)
    sandbox/    spawn.ts                                        (4a, beside bwrap.ts)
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
- **Anthropic seams (item 4, planned 2026-11-04 as 4a–4l, §3 Item 4; interfaces §2.8):** `ClaudeBackend implements AgentBackend` in `src/anthropic/` (4h), mirroring `EsaBackend`'s seams (gate, engine, store, config, paths, clock, emit, treeHash, its own `LoopDetector` per launch and the ledger's active time). It runs `claude -p` on DESIGN §11a's line inside `netLine` (4a adds the secret route: the token goes to bwrap as NUL-separated `--setenv` arguments on an inherited pipe, `--args <fd>`, never on argv; SPIKE §14 item 4) behind `EgressProxy.open(id, ['api.anthropic.com:443'])` (A-S4 found no other host). The control-protocol host (4e) sends `initialize` with the `PreToolUse` registration (`timeout: 2147483`) first and requires `hooks_applied: true` and `account.tokenSource === "CLAUDE_CODE_OAUTH_TOKEN"` in its response (G432); every `hook_callback` goes to the gate's `check` (with G61's `mcp__fleet__` prefix removed at the gate's entry, 4d, G433) and its answer is delayed for pacing (4g) or held while parked. The stream reader (4b) turns frames into `WorkerEvent`s and usage; the outcome is `result.is_error`, never `subtype` (A-S7). Stop per DESIGN §4 with §13's 2.1.318 facts (G444). The mod's `agent` role (4j) uses the measured `tool.check` + `tool.call` pattern (A-S6). Wiring (4k) picks `ClaudeBackend` for an Anthropic type when the pipeline's account has a token, `ScriptedBackend` under `--dev` otherwise, and otherwise leaves the task `ready` with the reason that names `fleet token set` (G54's "not built yet" goes, G440). `fleet token set` is built (2026-10-27, `src/cli/token-set.ts`); the socket `token` call leaves 501 in 4f/4k.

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

### 2.8 Anthropic (`sandbox/spawn.ts`, `anthropic/*`; item 4)

§2.1 is unchanged: `ClaudeBackend` adds a producer of the same `WorkerEvent`s. `request.usage` carries `Usage` below; `session.how` carries the ending's text (`is_error`, the `<synthetic>` message).

```ts
// 4a (sandbox/bwrap.ts, sandbox/spawn.ts)
export interface SecretNetSpec extends NetSpec { secrets: Record<string, string> }   // keys /^[A-Z_][A-Z0-9_]*$/, not in env, no NUL
export function netLineSecret(s: SecretNetSpec, fd: number): { argv: string[]; payload: Buffer };
  // argv = netLine's with `--args <fd>` after --clearenv and the plain --setenv list, before the forwarder's `--`;
  // payload = `--setenv\0K\0V\0` per secret. No secret value ever appears in argv.
export function spawnSandboxed(argv: string[], payload: Buffer, o: { cwd: string; stdio: 'pipe' }): ChildProcess;
  // spawns /usr/bin/bwrap with stdio[fd] a pipe; writes the payload and ends it before returning; env {}.

// 4b (anthropic/frames.ts: the frame types as measured on 2.1.318; anthropic/stream.ts)
export interface Usage { input: number; output: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number; model: string; messageId: string }
export interface RateLimit { status: 'allowed' | 'allowed_warning' | 'rejected'; resetsAt?: number /* Unix s */;
  windows: Record<string, { utilization?: number; resetsAt?: number; status?: string }> }
export type StreamFact =
  | { kind: 'init'; sessionId: string; tools: string[]; model: string }
  | { kind: 'event'; event: WorkerEvent }                       // call, result, text, thinking, request (with usage)
  | { kind: 'usage'; usage: Usage }                             // once per message id, its last frame (G437)
  | { kind: 'rate'; rate: RateLimit }
  | { kind: 'retry'; attempt: number; maxRetries: number; delayMs: number; error: string }
  | { kind: 'result'; isError: boolean; subtype: string; text?: string; errorText?: string; numTurns: number;
      usage?: Usage[]; costUsd?: number }                       // errorText from the <synthetic> assistant message
  | { kind: 'malformed'; line: string };                        // logged redacted, never fatal
export class StreamReader { constructor(o: { attemptId: number; session: number; clock: Clock });
  push(chunk: Buffer | string): StreamFact[]; end(): StreamFact[] }

// 4e (anthropic/control.ts)
export interface HookCall { requestId: string; toolUseId: string; tool: string; input: Record<string, unknown> }
export type HookAnswer = { allow: true } | { allow: false; reason: string };
export class ControlHost {
  constructor(o: { stdin: Writable; onHook(c: HookCall, signal: AbortSignal): Promise<HookAnswer>;
    delay(): number /* 4g pacing ms */; clock: Clock; timers: Timers });
  initialize(): Promise<{ hooksApplied: boolean; tokenSource?: string; apiProvider?: string }>;  // first frame; rejects on timeout
  onControl(frame: unknown): void;                    // control_request (hook_callback, others → error reply) / control_response
  turn(text: string, priority: 'now' | 'next'): void; // every turn carries a priority (G450)
  interrupt(): Promise<void>;
  hold(): void; release(): void;                      // defers hook answers and turns (G447)
  pending(): HookCall[];                              // callbacks not yet answered
  close(): void;                                      // aborts pending onHook signals; later callbacks are denied
}

// 4f (anthropic/token.ts)
export interface TokenStatus { account: AccountName; present: boolean; setAt?: number; expiresAt?: number; expiring: boolean; down?: string }
export function readToken(p: Paths, account: AccountName): string | undefined;   // per launch; never cached, never logged
export function tokenStatus(p: Paths, account: AccountName, policy: PolicyConfig, now: number): TokenStatus; // mtime + 365 d (G440)

// 4g (anthropic/usage.ts)
export function weightedOf(u: Usage, weights: Record<string, { token_weight: number }>): { key: string; weighted: number }; // G437
export class AnthropicMeter {
  constructor(d: { store: Store; config: () => FleetConfig; clock: Clock });
  record(account: AccountName, u: Usage): void;        // every configured window, window_start = floor(at / span) * span
  rate(account: AccountName, r: RateLimit): void;      // server utilization; rejected → capped until resetsAt
  level(account: AccountName): number;                 // u = max(local used / cap, server utilization), 0..∞
  pacingMs(account: AccountName): number;              // G438
  steering(account: AccountName): boolean;             // wire.ts's TemplateEngine `steering` dep
  canStart(account: AccountName): { ok: true } | { ok: false; reason: string; until?: number }; // slow start, hard cap
}

// 4h (anthropic/launch.ts, backend.ts, handoff.ts)
export interface ClaudeLine { argv: string[]; payload: Buffer; configDir: string; promptFile: string; proxy: EgressBox }
export function buildLine(i: { spec: LaunchSpec; tools: string[]; prompt: string; token: string; paths: Paths;
  claudeBin: string; modDir: string; egress: EgressProxy; session: number; maxTurns: number }): Promise<ClaudeLine>;
export function toolsFor(type: AgentType, performer: 'check' | 'produce' | 'none'): string[];   // G434: built-ins + mcp__fleet__…
export function transcriptHandoff(configDir: string, why: string): string | undefined;          // G445
export class ClaudeBackend implements AgentBackend {
  readonly kind: 'claude';
  constructor(d: { gate: PolicyGate; engine: Pick<TemplateEngine, 'handle'>; store: Store; config: () => FleetConfig;
    paths: Paths; clock: Clock; egress: EgressProxy; meter: AnthropicMeter; emit: (e: WorkerEvent) => void;
    treeHash: TreeHashFn; claudeBin: string; modDir: string; down: (account: AccountName, why: AnthropicDown) => void;
    spawn?: typeof spawnSandboxed /* tests: the fake claude without bwrap */ });
  hasToken(account: AccountName): boolean;
}
export type AnthropicDown = { kind: 'api' | 'auth' | 'config'; reason: string } | { kind: 'rate'; until: number };

// 4i (anthropic/haiku.ts)
export type HaikuResult = { ok: true; text: string; usage: Usage[] } | { ok: false; error: 'outage' | 'auth' | 'rate' | 'harness' | 'timeout'; reason: string };
export function haiku(d: HaikuDeps, i: { account: AccountName; purpose: 'digest' | 'choose' | 'summarize';
  system: string; user: string; timeoutMs?: number }): Promise<HaikuResult>;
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

### Item 4: the Anthropic half (planned 2026-11-04)

The A-S checks passed on 2.1.318 (SPIKE.md §14; facts in DESIGN §13's block "On a `setup-token` token, inside fleetd's line"). Every test here rests on those facts, the §11a line and its paragraph, §4 Loop detection and stopping, §5 Anthropic and Endpoint outage, §6 Anthropic agents and Read-only types, §7 Haiku calls, §10 and §12. Writable Anthropic types are out (§15 A-P2), so every line mounts the worktree read-only and no type has Bash (A-P4 stays moot). Rules for every sub-item: a token appears in no argv, log line, error message, test fixture or store row; tests use the fake token `sk-ant-oat01-FAKE-test-token` and assert it is absent from argv, logs and the state dir. Unit tests use the fake `claude` (4c) without bwrap; bwrap and real-`claude` cases are `test/integration/*.int.test.ts` and `test/live/*.live.test.ts`, run by the orchestrator. Run fleetd's tests with `PATH=/usr/bin:$PATH`. The park path (4e, 4h: a `hook_callback` left unanswered while an ask waits) rests on §13's stated 2147483 s timeout; SPIKE §14 item 11 (a 3 h hold) is still running at planning time (ends about 10:13). If it fails, the park path needs a G-item (a shorter timeout with a re-ask) before 4k wires it.

**O1 (the owner, before 4l; nothing else waits on it).** The dev config dir is `~/.config/fleet` (it holds `router.key`; the live tests read it) and has no `accounts/` yet. 4f adds `config.example/accounts/owner.json` (the fixture `test/fixtures/config/basic/accounts/owner.json`, with `unix_user` the owner's). The owner copies it to `~/.config/fleet/accounts/owner.json`, then runs `fleet token set owner --config-dir ~/.config/fleet < ~/.config/fleet/spike-anthropic.token` (stdin, never argv), checks `ls -l` shows `owner.token` 0600, and may then delete the spike file. fleetd never reads `spike-anthropic.token`.

**4a. The secret route and the sandboxed spawn.** Files: `src/sandbox/bwrap.ts` (`netLineSecret`), `src/sandbox/spawn.ts`, `test/sandbox/bwrap-secret.test.ts`, `test/integration/sandbox-secret.int.test.ts`. Interfaces: §2.8 4a. Depends on nothing. Security: Claude writes tests and code.
- argv is `netLine`'s for the same spec with `--args <fd>` inserted after `--clearenv` and the plain `--setenv` list and before the forwarder's `--` (the order bwrap needs: `--clearenv` before the secret `--setenv`s); no secret value or key-value pair is in argv; the payload is exactly `--setenv\0K\0V\0` per secret; `esaMounts`' tail check still holds for the plain part [§11a "it goes to bwrap as `--setenv` arguments read from an inherited pipe"; SPIKE §14 item 4].
- refused: a secret key also in `env`, a proxy variable as a secret, a key outside `/^[A-Z_][A-Z0-9_]*$/`, a value containing NUL or empty, `fd` < 3.
- `spawnSandboxed` writes the payload and ends the pipe before returning; the child's env is `{}` (bwrap's own environ holds no secret); a payload write error kills the child and rejects.
- integration: bwrap runs `sh -c 'printf %s "$SECRET_X" > out; cat /proc/self/cmdline'` inside `netLineSecret`: `out` holds the value; a host-side scan of every `/proc/*/cmdline` and of bwrap's `/proc/<pid>/environ` while the child sleeps finds the value in none [SPIKE §14 item 4 scan].

**4b. The stream reader.** Files: `src/anthropic/frames.ts` (types only, Claude), `src/anthropic/stream.ts` (`impl`), `src/anthropic/redact.ts` (Claude: the one helper every Anthropic log and malformed line passes through), `test/anthropic/{stream,redact}.test.ts`, `test/fixtures/anthropic/*.jsonl` (redacted copies of the spike's `stream.jsonl` files from `~/.cache/fleet/spike/a-s-2026-11-04/`: as1-haiku, as4-sandbox, as6-next, as7-outage, x-interrupt, x-priority-now; the orchestrator copies them and greps them for the token first). Interfaces: §2.8 4b. Depends on nothing.
- `system/init` → `init` (session id, tools, model); `assistant` `tool_use` → `call` (callId = `tool_use_id`, the raw tool name); the `user` frame's `tool_result` → `result` (`is_error`); `text` and `thinking` blocks → deltas from the partial `stream_event`s, never doubled by the final `assistant` frame; `stream_event` `message_start`…`message_stop` → one `request` with its ms and its usage [A-S7; G446].
- usage: one `usage` fact per `message.id`, from that message's last frame (partial frames repeat it), with the 5 m/1 h cache split; per-turn cost kept from `model_usage_since_last_result` (`modelUsage` and `total_cost_usd` are cumulative per session) [A-S7; G437].
- `rate_limit_event` → `rate` with `status`, `resetsAt` (Unix seconds) and `unifiedWindows`; a `rejected` frame in the documented shape (a hand-written fixture, since none was provoked) is read the same [A-S2].
- `system/api_retry` → `retry`; the outage fixture's `result` is `isError: true` with `subtype: "success"` and `errorText` from the `<synthetic>` assistant message; `x-interrupt`'s `error_during_execution` result is `isError` with the subtype kept [A-S7; §13 stdin bullet].
- a line that is not JSON is `malformed` with the line redacted (the reader is given the token's set of strings to cut, G453); a frame split across chunks parses once.

**4c. The fake `claude`.** Files: `test/helpers/fake-claude.mjs`, `test/helpers/fake-claude.ts` (scenario types and a `fakeClaudeSpawn` that runs it with no bwrap), `test/helpers/fake-claude.test.ts`. Depends on nothing. Claude (it is the oracle for 4e, 4h, 4i). Behaviour is G453; the self-test drives one scenario of each kind.

**4d. G61 at the gate.** Files: `src/policy/classify.ts` (`fleetToolName`), `src/policy/gate.ts` (the entry), `src/policy/evaluate.ts` (rule ids only), `test/policy/classify.test.ts` (extended), `test/policy/gate-claude-names.test.ts`. Depends on nothing. Security: Claude.
- on backend `claude`, `check` replaces `mcp__fleet__<name>` by `<name>` before anything reads `call.tool`, so the evaluator, `RESULT_TOOLS`, `CHECK_ONLY`, stopping's "only `fleet_handoff`", citation pinning and the `tool_calls` row all see `fleet_verdict`, not `mcp__fleet__fleet_verdict` (today `mcpOf` would classify it `mcp` first and the result-tool checks would miss it) [§10; STEP-4-PLAN G61; G433].
- `mcp__fleet__<x>` with `<x>` outside the closed claude set (`fleet_handoff`, `fleet_ask`, `fleet_verdict`, `fleet_answer`, `fleet_escalate`, the four git tools) is denied with rule `fleet.unknown-tool` (4d adds it to `evaluate.ts`'s `RuleId` list, together with every item-4 rule id: `claude.unknown-callback` (G459), `claude.outcome-recorded` (G435), `claude.stop` (G444), `claude.internal`; 10a); on backend `esa` the prefix means nothing (an MCP name as today); `recordResult` takes the same mapping.
- cases: a judge's `mcp__fleet__fleet_verdict` with bad citations is denied naming the group; a stopping attempt's `mcp__fleet__fleet_handoff` is allowed and `mcp__fleet__fleet_git_log` denied; a producer's `mcp__fleet__fleet_verdict` is denied by G19's check-only rule.

**4e. The control-protocol host.** Files: `src/anthropic/control.ts`, `test/anthropic/control.test.ts` (on 4c's fake). Interfaces: §2.8 4e. Depends on 4b, 4c. Claude.
- the first frame written is `initialize` with `hooks: { PreToolUse: [{ matcher: '*', hookCallbackIds: ['fleet-pre'], timeout: 2147483 }] }`; `initialize()` resolves with `hooks_applied` and `account.tokenSource`/`apiProvider` from the response, and rejects after 30 s [§11a; §13; SPIKE §14 items 1, 6; G432].
- each `hook_callback` → `onHook` → a `control_response` `{ subtype: 'success', request_id, response: { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' | 'deny', permissionDecisionReason } } }`, sent no sooner than `delay()` ms after the verdict; answers may go out of order; a callback for an id it was not registered with, or after `close()`, is answered deny [§6 "never answers a hook_callback for a process it does not know"; G459].
- a callback whose verdict is pending (a park) stays unanswered, however long; `close()` aborts its signal (the gate withdraws the ask) [§6 Grey zone].
- `turn` is paced as hook answers are (no sooner than `delay()` after the previous turn's `result`, DESIGN §5 lever 1) and writes `{ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: '', priority }`; a turn with no priority is a type error; `interrupt` sends `{ subtype: 'interrupt' }` and resolves on its response [§11 channel 2; §13; G450].
- `hold` defers every answer and turn until `release`, in order (G447); other control requests from the engine get an error response and a log line.

**4f. Tokens and item 4's config keys.** Files: `src/anthropic/token.ts`, `src/socket/handlers/token.ts` (`impl` from the stub beside `result.ts`), `src/config/{types,schemas}.ts` (the new keys), `config.example/accounts/owner.json`, `test/anthropic/token.test.ts`, `test/socket/token.test.ts`, `test/config/anthropic-keys.test.ts`. Interfaces: §2.8 4f. Depends on nothing. 4k registers the handler and takes `token` out of `LATER_CALLS` in the same commit, so the call is never unserved and not 501. Claude writes the tests and `token.ts`.
- `readToken` reads `accounts/<name>.token` at each launch, refuses a symlink, a file not owned by fleetd's uid or wider than 0600 (owner issue `token-file:<account>`, no launch), trims the one newline; the value is returned, never stored, logged or put in an error [§8 "re-read on change"; §12; G440].
- `tokenStatus`: `present`, `setAt` the file's mtime, `expiresAt` = mtime + 365 d, `expiring` within `policy.token_expiry_warn_days`, `down` from the account's Anthropic down state; never the token or its length [§5 Endpoint outage "a token near its one-year expiry"; G440].
- config: `policy.json` gains `anthropic_levers { slow, steer, cap }` (G438), `anthropic_max_turns`, `stop_turn_grace_ms`, `handoff_deadline_ms` (G441, G444); `agents/<type>.json` gains `max_turns?` (G441); each optional with the default given there; the fixtures still load unchanged and the defaults apply when a key is absent.
- socket `token {}` (an acting call already): the attachment's account's status; the engineer's attachment gets every account's; no field accepts a token, and a body carrying one is refused 400 without echo [§8 "`/fleet token` shows status and expiry only and never accepts a token"; §11].

**4g. Usage, pacing and the levers.** Files: `src/anthropic/usage.ts` (`impl`), `test/anthropic/usage.test.ts`. Interfaces: §2.8 4g. Depends on nothing. Claude writes the tests (table-driven).
- weights: the model id maps to the `endpoints.json` key by prefix (`claude-haiku-5-5` → `haiku`, `claude-opus-5-5` → `opus`, `claude-fable-5-1` → `fable`); weighted per G437; `record` upserts every configured window of the account [§5 Anthropic; §12 `token_weight`].
- `rate`: server utilization per window type kept; `rejected` caps the account until `resetsAt` (seconds → ms) [A-S2].
- `pacingMs`, `canStart` and `steering` per G438's table (slow start, steering, hard cap, `rpm` floor); `canStart`'s refusal reason names the account and the time it clears [§5 levers 1–4].

**4h. `ClaudeBackend`.** Files: `src/anthropic/{launch,backend,handoff}.ts`, `test/anthropic/{launch,backend,backend-endings,backend-stop,handoff}.test.ts` (on 4c's fake via `spawn`). Interfaces: §2.8 4h. Depends on 4a, 4b, 4c, 4d, 4e, 4f, 4g. Claude.
- line: §11a exactly, under G441–G443: env built from scratch (no `ANTHROPIC_*`, no `NO_PROXY`; the token only as a secret), `--setting-sources ""`, `--model` from the type, `--system-prompt-file` (type prompt then skills, stable first), `--tools` from `toolsFor` (G434), `--permission-mode dontAsk`, `--max-turns` (G441), `--plugin-dir` the mod dir, `--strict-mcp-config`, `--settings` with `attribution: false`, `totalTokensReminder: "off"` and `pluginConfigs.fleet.options { role: "agent", task, attempt, git }`, the stream-json flags; `--effort` and `--mcp-config` only when declared (a type declaring `mcp` is refused at launch until an MCP config writer exists, G457); never `--bare`, `--resume`, `--dangerously-skip-permissions` or `--debug-file`; `GIT_DIR`/`GIT_WORK_TREE` only with `type.git` [§11a; §6 Read-only types; CLAUDE.md].
- launch: `EgressProxy.open('claude-<attempt>-<session>', ['api.anthropic.com:443'])`, a `sessions` row (`engine_session_id` from `init`), `initialize` before the first turn; `hooks_applied` false or `tokenSource` other than `CLAUDE_CODE_OAUTH_TOKEN` kills the process and ends per G432; the first turn is `spec.firstTurn` (with `spec.handoff` for a replacement) at `priority: "next"` [§11 channel 2; A-S1].
- every `hook_callback` → `gate.check({ task, attempt, ctx: { backend: 'claude', readOnly: true, … } }, { tool, input }, { signal, callId: tool_use_id })`; a stream-side guard kills a process whose `tool_use` reaches its `tool_result` with no callback seen (G432); `call`/`result` events → `gate.recordResult`, the `WorkerEvent` emit, the loop detector and the ledger (G446) as `EsaBackend` does; a trip stops with `model` and fails the attempt with the trigger [§4 Loop detection; §6 "the error streak is counted from the transcript"].
- outcomes per G435 and endings per G436, each a test: handoff, verdict, escalate, question (the session stays; `reply` is a `next` turn, G448), max turns, an outage (no attempt used, the account down through `down`), auth, a rejected rate limit, no outcome (one nudge), a crash.
- stop per G444 (`model`: stopping, the pending call denied, the `now` turn, the interrupt after the grace, the ignored-deny count, SIGTERM then SIGKILL; `file`: at once; a judge or Fable: no handoff) and `cancel` (SIGTERM, no handoff); the transcript handoff per G445 from the session's `projects/**/*.jsonl`; `hold`/`release` through the host (G447) [§4; §13 "since 2.1.318, aborts a running tool at once"].
- usage: every `usage` fact to `meter.record`, every `rate` to `meter.rate`; pacing is the host's `delay` [§5].
- tests assert the fake token never appears in argv (the fake records its own argv and `/proc/self/cmdline`), in a log line or under the state dir, and that the fake saw it in `CLAUDE_CODE_OAUTH_TOKEN` (it reports equality only).

**4i. The Haiku one-shot.** Files: `src/anthropic/haiku.ts`, `test/anthropic/haiku.test.ts` (fake). Interfaces: §2.8 4i. Depends on 4h (its `buildLine`). Claude.
- the §11a line with `--model haiku`, `--tools ""`, `--max-turns 1`, no git env, the assembled input as the system prompt file and `user` as the one turn (G449); `initialize` with the hook (every callback denied); returns the `result` text, or a typed error from G436's map; SIGTERM at `timeoutMs` (default 60 s) [§7 Haiku calls; A-S5].
- usage recorded to the account; nothing written to `attempts`; the config dir removed after the call; at most 4 at once per account, queued beyond.
- exported for step 3's chooser (`ports.chooser` stays first-candidate until step 3 wires it), the judges' summaries and the digest step (D-P8); nothing calls it in step 2 but 4l.

**4j. The mod's agent role.** Files: `mod/hooks/agent/{index,stubs,git}.ts`, `mod/hooks/lib/agent-schemas.ts`, `mod/hooks/register.ts` (`registerAgent(on, opts)` beside `registerClient`), `mod/hooks/agent/*.test.ts`, `test/mod-lib/agent-schemas.test.ts` (node:test, repo root, per the 4a ruling), delete `mod-warden/`. Depends on nothing for its unit tests; its real-engine case is in 4l. Claude (use the `plugin-authoring` skill). Gate: `claude plugin validate mod`, `tsc -p mod`, `claude plugin test mod`.
- registers at `session.start`, `isDeferred: false`: `fleet_handoff`, `fleet_ask`, `fleet_escalate`, `fleet_verdict`, `fleet_answer`, and with `options.git` the four git tools; each registration refused by `--tools` is caught and logged at debug, never thrown (G434); the schemas match fleetd's `RESULT_TOOLS` for the shared two (a repo-root test compares them) and DESIGN §10 for the rest [§10].
- the measured pattern (SPIKE §14 item 6): a `tool.check` hook per tool records `{ decision, reason }` by `tool_use_id`; the `tool.call` hook awaits `next(e)` (which runs the check and the wire hook), then acts only on a recorded `allow`, consumed once; anything else (a deny, no record, `next` throwing) answers `{ deny: <fleetd's reason or "fleetd did not allow this call"> }` (G452).
- stubs answer fixed text: `fleet_handoff` "Handoff recorded. Stop now."; `fleet_ask` "Question sent; stop now." (DESIGN §6 Questions); `fleet_verdict`, `fleet_answer`, `fleet_escalate` "Recorded. Stop now." fleetd records them from the hook, never from the mod [§6 Anthropic agents].
- git tools per G451: `$.process.run(['git', …])` with fleetd's fixed `-c` flags, the four operations only, revisions and paths checked, output cut at 64 KiB with a note; no other process is run [§6 Read-only types].
- `options.role` `agent` registers no client hooks and no guard; `mod-warden/` is deleted (nothing outside it imports it; `grep -rn mod-warden` is empty but for docs). The CLAUDE.md layout lines on `mod-warden/` and "the spike code still has the old `client`, `hub` and `worker` roles" are then stale (mod/ already has only `client` and `agent`): listed for the owner (G456), not edited by the build.

**4k. Wiring.** Files: `src/daemon/wire.ts`, `src/daemon/args.ts` (`--claude-bin`, `--mod-dir`, G442), `src/socket/protocol.ts` (`token` out of `LATER_CALLS`), `src/scheduler/loop.ts` (`#launchAnthropic`), `src/esa/replace.ts` (`replaceAfterRestart`'s claude branch), `test/daemon/wiring-anthropic.test.ts`, `test/scheduler/loop-anthropic.test.ts`, `test/esa/replace.test.ts` (extended). Depends on 4f, 4g, 4h, 4i. Claude. The only sub-item touching `wire.ts`, `loop.ts` and `replace.ts`: never in parallel with another edit to them.
- `backends`: one `AnthropicMeter`, one `ClaudeBackend` (fake-free), `live()` includes it; the TemplateEngine's `steering` dep becomes `meter.steering` (G438); the socket registers 4f's `token`; a start-time and daily `token-expiry:<account>` check raises the engineer's issue (G440); `claude --version` checked once at start (G442).
- `#launchAnthropic` per task: the pipeline's account has a token → `ClaudeBackend` after `meter.canStart` (its refusal is the task's `state_reason`); no token and `--dev` → `ScriptedBackend`; else the reason "no Anthropic token for account <a>: run `fleet token set <a>`"; an account down (G439) → its reason; `ANTHROPIC_NOT_BUILT` is deleted with its tests [G54; §5 levers].
- restart (G59): a running attempts row with endpoint `anthropic` and no handoff gets G445's transcript handoff from its last session's config dir; a judge, Fable or Haiku row gets none (re-run, no attempt used) [§11a "dies with fleetd, then re-run if stateless, else replaced from its handoff"].
- shutdown: Anthropic handles stop through 5a's `stopAttempt`, whose `resident: () => false` gives `file`: the transcript handoff, as §11a intends (G444: do not "fix" it to `model`).

**4l. Integration, live and evidence.** Files: `test/integration/claude-backend.int.test.ts` (bwrap + fake `claude`), `test/live/anthropic.live.test.ts`, `test/live/exit-run-anthropic.live.test.ts`, `test/integration/exit-run-world.ts` (an option for a real judge), `test/runners/evidence*.test.ts` (a fixture of the real layout). Depends on 4j, 4k, and O1 for the live files. Claude writes them; the orchestrator runs them (G454).
- integration: `ClaudeBackend` with the fake `claude` inside `netLineSecret` behind a live `EgressProxy` (the fake connects to a fake upstream through `HTTPS_PROXY`): the token reaches the fake only through the fd; the `/proc` scan finds it in no cmdline; the worktree is read-only; `~/.config/fleet` is empty; no `/run/user`.
- live (`FLEET_LIVE_ANTHROPIC=1`, else skipped with the reason): (1) one Haiku one-shot answers "ok", usage rows on `owner`, `hooks_applied` and `tokenSource` checked; (2) a judge attempt on `--model haiku` (cheap) in a scratch worktree whose prompt asks it to call `fleet_git_status` then `fleet_verdict accept`: both reach the wire hook with full input (4d's names), the git tool runs inside the sandbox through the pinned mod bound read-only (the engine lays `types/` only where it can write, so this also confirms a read-only mod dir loads), the verdict reaches the engine, `tool_calls` rows carry rules, the first turn at `priority: "next"` behaves as the spike's (G450); (3) after cancel and cleanup, `tasks/<task>/evidence/claude/<attempt>/<session>/` holds the transcript from `<workers>/<task>/<attempt>/<session>/projects/**/*.jsonl` (G431 confirmed on a real run); (4) the token appears in no file under the state dir, no log, no stream line and no `/proc/*/cmdline`.
- live exit run (`exit-run-anthropic.live.test.ts`, `FLEET_LIVE_ANTHROPIC=1`): the 9b exit world with FakeRouter's scripted test-writer, the hand-written fact sheet, and judge-tests performed by the real `ClaudeBackend` (type `judge` on `--model haiku`, a prompt that accepts): asserts one judge-tests attempt, verdict `accept`, the gate commit with fleetd's trailers, then cancel and cleanup. Cost: one Haiku call per judge-tests attempt, under $0.01.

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

item 4 (all of items 0–3 and 5–10 are built):
4a, 4b, 4c, 4d, 4f, 4g, 4j ← nothing (4j's real-engine case is in 4l)
4e ← 4b 4c        4h ← 4a 4b 4c 4d 4e 4f 4g        4i ← 4h
4k ← 4f 4g 4h 4i  4l ← 4j 4k O1
```

- **Item 4's groups:** Q0 (now, in parallel): 4a, 4b, 4c, 4d, 4f, 4g, 4j (disjoint files: `sandbox/`, `anthropic/{frames,stream}`, `test/helpers/fake-claude*`, `policy/{classify,gate}`, `anthropic/token` + `socket/`, `anthropic/usage`, `mod/`). Q1: 4e. Q2: 4h. Q3: 4i. Q4: 4k. Q5: 4l (orchestrator runs; live needs O1). Critical path: 4c → 4e → 4h → 4i → 4k → 4l. 4i builds its own line from `launch.ts`'s shared bind, env and mask logic (`buildLine` as committed always adds the plugin dir and takes a LaunchSpec): a Haiku mode or a sibling builder, with `buildLine`'s attempt output byte-identical (4i review, 2026-11-04 11:35). `agents/haiku.json`'s `system_prompt_file` is then unused by `haiku()`, which takes the caller's assembled `system`: step 3 reads it into the stable head, or 9a drops it.
- **Item 4's shared files:** `src/daemon/wire.ts`, `src/scheduler/loop.ts`, `src/esa/replace.ts` (4k only); `src/policy/{gate,classify,evaluate}.ts` (4d only); `src/socket/protocol.ts` (4k only); `src/config/{types,schemas}.ts` (4f only); no item-4 sub-item edits `main.ts`, `store/attempts.ts` or `esa/backend.ts`; if 4h finds it needs a store method, it adds it to `store/attempts.ts` itself and nothing else runs on that file meanwhile.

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
| 4a secret route, spawn | Claude | Claude | security: the token's only route |
| 4b stream reader | Claude | `implement` (`stream.ts`; Claude writes `frames.ts`) | table-driven over fixtures |
| 4c fake `claude` | Claude | Claude | the oracle for 4e, 4h, 4i |
| 4d G61 at the gate | Claude | Claude | security: the policy's entry |
| 4e control host | Claude | Claude | async protocol, fail closed |
| 4f tokens | Claude | Claude (`token.ts`); `implement` (the socket handler from a stub) | the file checks are security; the handler is the 8c pattern |
| 4g usage, pacing | Claude | `implement` | pure, from G437/G438's tables |
| 4h ClaudeBackend | Claude | Claude | security and orchestration |
| 4i Haiku one-shot | Claude | Claude | small, but it launches the line |
| 4j mod agent role | Claude | Claude | engine hooks; local jobs lack `claude` and the engine types |
| 4k wiring | Claude | Claude | everything meets |
| 4l integration, live | Claude | orchestrator (runs them) | bwrap, real `claude`, the token |

Item 4 uses local models only for 4b's `stream.ts`, 4f's handler and 4g, each with its failing tests committed and the types (`frames.ts`, §2.8) in place; they cannot run `claude`, `bwrap` or network tests, and get no token, real or spike. Every sub-item follows BUILD-STATUS "Process" (test-writer → test review → implementer → implementation review → final review → commits by path; 3 tries, then Fable); each subagent gets its own scratchpad subdir.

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

Item 4's gaps (2026-11-04; G61–G431 are in STEP-4-PLAN and BUILD-STATUS):

- **G432. The launch checks.** DESIGN §11a names `initialize` first but not what fleetd checks in its answer; the spike's responses carry `hooks_applied: true` (in every `stream.jsonl` under `a-s-2026-11-04/`) and `account: { tokenSource, apiProvider }` (SPIKE §14 item 1). Proposed: `hooks_applied !== true`, `tokenSource !== "CLAUDE_CODE_OAUTH_TOKEN"` or `apiProvider !== "firstParty"` kills the process before any turn, marks the account down `config` (G439) with an engineer issue `anthropic-line:<account>`, and requeues the task through `outage` (fleetd's fault, no attempt used). Defence in depth: a `tool_use` whose `tool_result` arrives with no `hook_callback` seen for its `tool_use_id` (`dontAsk` would auto-allow Read, Grep and Glob if the hook were lost) kills the process the same way.
- **G433. Where the `mcp__fleet__` prefix goes.** STEP-4-PLAN G61 says "the classifier strips it", but the gate reads `call.tool` before and beside the classifier (`RESULT_TOOLS`, `CHECK_ONLY`, stopping's `fleet_handoff`, pinning). Proposed: the gate's `check` and `recordResult` map the name on backend `claude` at entry; `tool_calls.tool` holds the bare name; an unknown `mcp__fleet__*` is denied `fleet.unknown-tool`.
- **G434. Which stubs a type gets.** `AgentType` has `tools` and `git` but no stub list; DESIGN §10's table splits judges and Fable (`fleet_verdict`, `fleet_answer`, `fleet_escalate`) from producers (`fleet_handoff`, `fleet_ask`, `fleet_escalate`). Proposed: fleetd derives the set from the node (performer `judge` or a check function or a ladder rung → the check set; else the produce set; Haiku none), adds the git tools with `type.git`, and names exactly those as `mcp__fleet__…` in `--tools` beside the type's built-ins. The mod registers all of them and treats a refusal by `--tools` as normal (logged at debug); 4l confirms an unnamed mod tool is refused rather than offered (A-S5 showed only that naming one registers it).
- **G435. When a recorded call becomes the outcome.** DESIGN says fleetd records the stubs from the hook but not when it acts. Proposed: an allowed result-tool call's input and pinned citations are kept by `tool_use_id`; the engine event (`handoff`, `verdict`, `escalate`, `question`, `answer`) is sent at that call's `tool_result` without `is_error`; then fleetd waits for the turn's `result`, closes stdin (EOF ends `-p`), and sends SIGTERM 10 s later and SIGKILL 5 s after that if it lingers. Once an outcome is recorded for an attempt, every further `hook_callback` of it is denied with rule `claude.outcome-recorded` ("your <tool> was recorded; end the turn"), so the engine gets at most one outcome event per attempt (4h pins it); likewise one open `fleet_ask` at a time. A turn that ends with no outcome and no open question gets one nudge turn ("End with fleet_handoff…" for a producer, "…fleet_verdict" for a check; `attempts.nudges` + 1, `priority: "next"`), and a second such end is attempt-failed `no_result`.
- **G436. The ending map for a `claude -p` process**, as 2.2's for ESA. Proposed, read only from `is_error` and the facts before it, never from `subtype` alone (A-S7): outcome delivered → that event; `is_error` after `api_retry` frames or a `<synthetic>` `server_error` → `outage`, the account down `api`, the handoff from the transcript; text naming authentication (401, "OAuth", "authentication", "invalid x-api-key") → `outage`, down `auth`, the engineer's issue "the token needs renewing" (amended 2026-11-04 12:01: engineering asks go to the `engineer` account, DESIGN §3; only that person can run `fleet token set` on the host); a `rate_limit_event` `rejected` → `outage`, down `rate` until `resetsAt`; `subtype: "error_max_turns"` → attempt-failed `turns`; exit with no `result` and not killed by fleetd, or a spawn or bwrap failure → attempt-failed `harness`. Only `harness`, `turns`, `no_result` and the loop triggers use an attempt (§4 Escalation).
- **G437. Weighted usage.** DESIGN gives per-model weights but no formula, and `--include-partial-messages` repeats a message's usage on several frames. Proposed: one count per `message.id` (its last frame); weighted = (input + cache writes 5 m and 1 h + output + 0.1 × cache reads) × the model key's `token_weight`; the key by prefix of the model id (`claude-<key>-…`), an unknown model weight 1 with one warning; every configured window bucketed `floor(at / span_s) × span_s`. `result.modelUsage.costUSD` is summed per account per day for `usd_per_day`.
- **G438. The levers' thresholds.** DESIGN §5 orders pacing, slower starts, steering and the hard cap without numbers. Proposed: u = max over windows of (local weighted / `weighted_tokens`, the server's utilization for the matching window); pacing delay `base_ms` below u 0.5, then linear to `max_ms` at u 1.0, and never below 60000 / `rpm` ms between one account's hook answers when `rpm` is set (`tpm` unused in v1); slower starts at u ≥ 0.8 (one new Anthropic start per account per `max_ms`); steering at u ≥ 0.9 (the engine's `steering` dep); hard cap at u ≥ 1.0 or a `rejected` window until its `resetsAt`. Thresholds in `policy.json` `anthropic_levers { slow: 0.8, steer: 0.9, cap: 1.0 }`, defaults as given.
- **G439. An Anthropic account's down state and recovery.** DESIGN §5 says launches resume "once its monitor sees the endpoint up", but nothing monitors the API. Proposed: down is per account (`anthropic:<account>` in the scheduler's `down`); `api` retries after a backoff of 1, 2, 4 … 30 min, the next launch being the probe (success clears it); `rate` clears at `resetsAt`; `auth` and `config` clear when the token file's mtime changes or at a restart; the band and `status` show the reason.
- **G440. Token status, expiry and a missing token.** The token file holds only the token (token-set.ts), so fleetd cannot know its real expiry. Proposed: `expiresAt` = the file's mtime + 365 d (`setup-token`'s one-year life, §13); an engineer issue `token-expiry:<account>` from `token_expiry_warn_days` before it, checked at start and daily; the socket `token` returns `TokenStatus` (§2.8) and never the token or its length; with no token file, that account's Anthropic tasks wait `ready` with "no Anthropic token for account <a>: run `fleet token set <a>`" (under `--dev`, `ScriptedBackend` runs them instead). The file must be a regular file owned by fleetd's uid, mode 0600 or narrower.
- **G441. Paths and the turn budget.** §8 names `workers/<task>/<attempt>/<session>/` but not whether `<attempt>` is the id or n, where the prompt file lives, or where a Haiku call runs; `--max-turns <budget>` has no config field. Proposed: `<attempt>` is n and `<session>` the session's seq (as evidence's `esa/<n>`); the system prompt file at `<workers>/<task>/<n>/<seq>.prompt.md`, bound read-only outside the writable config dir so an agent cannot rewrite its replacement's prompt; Haiku in `<workers>/haiku/<uuid>/`, removed after the call and never evidence; `agents/<type>.json` gains `max_turns?`, default `policy.json` `anthropic_max_turns` (100), Haiku 1.
- **G442. Which `claude` and which mod in dev.** `fleet deploy` pins both in step 7. Proposed: `--claude-bin` (default the realpath of `~/.local/bin/claude`) and `--mod-dir` (default `<repo>/mod`, resolved from fleetd's own path); at start fleetd runs `<bin> --version` under `env -i` with no token: below 2.1.318 (the version every §13 fact here was measured on) Anthropic launches are refused with an engineer issue; any version other than 2.1.318 is logged as "re-check DESIGN §13" and allowed.
- **G443. The Anthropic line's mounts and environment**, beyond §6's list. Proposed: cwd the worktree read-only; with `type.git` the per-worktree git dir and the clone's common dir read-only; exchange dir read-only, artifact dir writable; the session config dir writable (a home bind when under home); the prompt file, the `claude` binary and the mod dir read-only; node `process.execPath`; masks the config dir, the socket dir, `~/logins`, `~/run` (§12 `masked_paths`); env exactly §11a's variables plus `HOME`, `PATH=/usr/bin:/bin`, `LANG`, `TERM=dumb`, the token only as a secret (4a). No `--debug-file` in production; tests may add one under the session dir.
- **G444. The stop sequence's timings.** DESIGN §4 gives the order, not the bounds. Proposed: `stop({ handoff: 'model' })` on a producer sets stopping, answers a pending callback deny ("stop now and call fleet_handoff"), writes the handoff request at `priority: "now"`; with no tool boundary or `result` within `policy.json` `stop_turn_grace_ms` (30 s), `interrupt` and the request again; after `stop_ignored_denies` (3, exists) ignored denies, a dead stdin, or `handoff_deadline_ms` (120 s) in all, SIGTERM, SIGKILL 5 s later, and G445's handoff. `stop({ handoff: 'file' })`: interrupt, SIGTERM at once, G445. A judge, Fable or Haiku: interrupt and SIGTERM, output discarded. Shutdown reaches Claude handles through 5a's `stopAttempt` with `resident: () => false`, so `file`: intended (§11a "dies with fleetd … replaced from its handoff"), not a bug.
- **G445. A handoff built from a Claude transcript.** §7 says a handoff a worker did not write is built from the stream-json transcript, without saying how. Proposed: from the session's `projects/**/<session id>.jsonl`, else fleetd's in-memory frames (the last 2000, G458): a header "fleetd built this handoff from the transcript; the worker wrote none", the last assistant text (at most 600 words), then the last 30 tool calls (name and compact input), at most 1000 words in all, no citations. Used by stop `file`, a crash, an outage and the restart branch.
- **G446. Active time of an Anthropic attempt.** Proposed: request spans from `message_start` to `message_stop` of the partial stream; tool spans from the `tool_use` to its `tool_result`, less the time its callback was pending (pacing, a park, a hold); `api_retry` waits add nothing; written to `LedgerRepo` as ESA's recorder does, so 7c's budget applies unchanged.
- **G447. `hold` on a Claude handle.** §5 never holds Anthropic agents (no GPU; they keep running under `/fleet pause`). Proposed: `hold` defers every hook answer and stdin turn until `release`, with no signal sent; nothing in v1 calls it, and `state()` says `held` meanwhile.
- **G448. A question's session.** Proposed: `fleet_ask` allowed → the stub's "Question sent; stop now" → the engine's `question` at its `tool_result`; the turn's `result` leaves stdin open and the handle `waiting`; `reply` writes the answer at `priority: "next"`; the type's `max_questions` caps them (the evaluator's).
- **G449. Haiku's line.** §11a: "A Haiku call is this line with no tools, `--max-turns 1`", which includes `--plugin-dir`; but `--tools ""` refuses every mod tool (SPIKE §14 item 5), so the mod has nothing to do there. Proposed: the Haiku line omits `--plugin-dir` and `pluginConfigs` (one less load, no refusal noise), keeps `initialize` with a deny-all hook, runs with an empty read-only cwd and no git env, is not an attempt (no `attempts` row; usage only). For the owner: confirm or keep the mod on that line.
- **G450. The first turn's priority.** §11 says every turn fleetd writes carries a `priority`; the spike's first turns carried none. Proposed: the first turn is `next`; 4l's live run confirms it behaves as the spike's.
- **G451. The git tools' surface.** DESIGN §6: four operations, paths confined, output bounded. Proposed schemas: `fleet_git_log { rev?, paths?, max_count? ≤ 200 }`, `fleet_git_diff { from?, to?, paths?, stat? }`, `fleet_git_show { rev, path? }`, `fleet_git_status {}`; a revision matches `^[A-Za-z0-9][A-Za-z0-9._/@^~{}-]{0,199}$` with no `..`; a path is relative, has no `..` segment, no leading `-` or `:`, at most 64; argv `git --no-pager -c core.fsmonitor=false -c core.hooksPath=/dev/null -c diff.external= <op> --no-ext-diff --no-textconv --no-color … -- <paths>`; `GIT_DIR`/`GIT_WORK_TREE` from the environment fleetd set, and `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null` if `$.process.run` takes an env; output cut at 64 KiB. 4l confirms `$.process.run` sees `GIT_DIR` inside the sandbox; if not, the fallback is `git --git-dir … --work-tree …` from `pluginConfigs` options, which needs two `userConfig` fields.
- **G452. The verdict record in the mod.** Proposed: keyed by `tool_use_id`, consumed by the one `tool.call` that reads it, dropped after 10 min unread; no record, a deny, or `next(e)` throwing answers `{ deny }` with fleetd's reason when known (the text after `hook error: `), else "fleetd did not allow this call". The string match on `next(e)`'s error text (SPIKE §14 item 6) is not used: it is only a fallback for a missing `tool.check`, which then fails closed anyway.
- **G453. The fake `claude` and redaction.** Proposed: `fake-claude.mjs` reads a scenario file named by its one argument (never the token), checks it was started with the §11a flags it is told to expect, records its argv, its own `/proc/self/cmdline` and whether `CLAUDE_CODE_OAUTH_TOKEN` equals the expected fake (a boolean, never the value) to a report file; answers `initialize` (with `hooks_applied` and `tokenSource` settable), emits `init`, scripted assistant `tool_use`s each preceded by a `hook_callback` (tool names as the engine gives them, `mcp__fleet__…` included) and waits for the answer; scripted `rate_limit_event`, `api_retry` × n then `success` + `is_error`, `<synthetic>` text, `error_max_turns`; queues a `priority: "now"` turn until the running scripted tool ends and an unprioritized one is a protocol error; `interrupt` aborts a running scripted tool at once and ends the turn `error_during_execution`; writes a transcript under `CLAUDE_CONFIG_DIR/projects/<slug>/<session>.jsonl`; can connect through `HTTPS_PROXY` to a URL for 4l. Every reader and log path in fleetd's Anthropic code redacts the account's token string before writing anything (as the spike driver did).
- **G454. Live runs.** Proposed: `FLEET_LIVE_ANTHROPIC=1` gates `test/live/anthropic*.live.test.ts` and `exit-run-anthropic.live.test.ts` (skipped with the reason otherwise; `npm run test:live` sets both live flags); the world's temp config dir gets the token by `fleet token set owner --config-dir <tmp>` with stdin from `FLEET_ANTHROPIC_TOKEN_FILE` (default `~/.config/fleet/accounts/owner.token`), never argv, removed in `after`; every model is `haiku`; each run scans the state dir, logs and `/proc/*/cmdline` for the token.
- **G455. The dev account.** `config.example/` has no `accounts/` (step 7's), and the dev config dir `~/.config/fleet` has none. Proposed: 4f adds `config.example/accounts/owner.json` (the basic fixture's, `unix_user` the owner's login); the account is `owner`, as in the fixtures; the owner installs it and the token (O1).
- **G456. CLAUDE.md's layout is stale** after 4j: "The spike code still has the old `client`, `hub` and `worker` roles" (mod/ has only `client` and `agent` since step 4) and the `mod-warden/` bullet. For the owner (the build does not edit CLAUDE.md): drop both lines once 4j lands.
- **G457. A type that declares `mcp` or `effort`.** §11a passes `--mcp-config` and `--effort` "only when the type declares them", but nothing writes the MCP config yet (§6 MCP, `mcp/<server>.json` comes with the first server). Proposed: `--effort` is passed as declared; a type with a non-empty `mcp` is refused at launch with an engineer issue until a writer exists (the judge example has `mcp: []`).
- **G458. Memory bounds for a live process.** Proposed: fleetd keeps the last 2000 frames per session in memory (for G445 when the transcript file is missing) and drops older ones; stdout lines over 4 MiB are cut and logged `malformed`; stderr is kept to its last 64 KiB, redacted, in the attempt's log on a crash.
- **G459. Callbacks fleetd does not know.** Proposed: a `hook_callback` with a callback id other than the one registered, for a process whose handle has ended, or for a tool outside that launch's `--tools` list is answered deny with rule `claude.unknown-callback` and logged; an unknown `control_request` subtype gets an error response.
- **G460. 4g's review rulings (2026-11-04 08:59, orchestrator).** A `rejected` event with no top-level `resetsAt` caps until the latest `resetsAt` among its windows, else the end of the account's longest local window: never open. A server window with no `resetsAt` is kept until a later event names it, and its cap clear time falls back the same way. A window's own `status: "rejected"` is ignored; only the top-level status caps. Every server window counts toward the level, `seven_day_overage_included` too, so a base window at 1.0 caps new starts even while overage would cover it: the fleet never spends overage (fits DESIGN's "limits are rate windows, not dollars"). `canStart`'s ok answer counts a start: call it once per launch, never for display. Follow-up for 4k: a server window at the cap with no `resetsAt` and nothing in flight keeps starts capped until a restart (no event replaces it), so 4k raises the hard-cap issue for a person; an account with no local windows and no `resetsAt` anywhere stays capped with no `until`.
- **G461. `usd_per_day` has no owner.** G437 sums `costUSD` per account per day, but no sub-item enforces `usd_per_day`. Proposed: 4h adds each turn's cost (4b's result fact `costUsd`/`costByModel`, from `model_usage_since_last_result`; `total_cost_usd` and `modelUsage` are cumulative per session and would double-count) to a per-account day total through a `cost(account, usd)` method on 4g's meter (added in 4h, not 4g), and `canStart` refuses past `usd_per_day` when it is set. The weighted formula itself (G437: cache writes at 1, reads at 0.1, output at 1) is a plan proposal, not DESIGN's; server utilization bounds the error.
- **G462. 4j's review rulings (2026-11-04 09:05, orchestrator).** `fleet_escalate` gains an optional `to: "fable" | "user"` in fleetd's `RESULT_TOOLS` as DESIGN §10 and `EngineEvent.escalate.to?` already have it, so the agent's schema keeps deep-equalling it (a one-line change in `esa/result-tools.ts`, made with 4j). `fleet_answer` is `{ answer, citations }`, both required, no question id. G451's `--no-ext-diff --no-textconv --no-color` apply to log, diff and show only (`git status` refuses them). A non-zero git exit is a `{ deny }` with git's stderr. An allow is `decision === "allow"`. 4j may edit `mod/hooks/register.test.ts`'s two agent-role cases, which pinned the stub.
- **G463. Git programs the repo can name (4j review, 2026-11-04 09:12, orchestrator).** G451's argv still let a repo run programs: `log.showSignature` with `gpg.program` on log and show, and a `filter.<x>.clean`/`process` driver from `.gitattributes` on diff and status (confirmed on git 2.53.0). Ruling: every fleet_git_* argv carries `-c log.showSignature=false -c core.attributesFile=/dev/null --attr-source=<the empty tree>` (the empty tree's id in the repo's object format: `4b825dc6…` for sha1, `6ef19b41…` for sha256, the two fleetd already uses in `runners/run.ts`; measured: it stops a clean filter that a plain `git diff` runs). `GIT_ENV` gains `GIT_NO_LAZY_FETCH=1` and `GIT_OPTIONAL_LOCKS=0`. Arguments are refused after `next(e)`, so fleetd's wire hook records every attempt. The tests pin the marker absent for gpg and for a clean filter on diff and status. **Amended 09:21:** `--attr-source` does not cover `$GIT_DIR/info/attributes`, so the tool first lists the configured drivers (`git <the same -c prefix> config --name-only --get-regexp '^filter\.'`, read once per session with the object format) and adds `-c filter.<d>.clean= -c filter.<d>.smudge= -c filter.<d>.process= -c filter.<d>.required=false` for each driver `<d>`; measured on git 2.53.0, that stops a clean and a process driver named from `info/attributes` on diff and status. A failed driver read is a deny, like a failed format read. **Amended 09:38 (Fable judge on 4j):** the prefix also carries `-c format.pretty=medium` (a `%G?` placeholder in a repo's `format.pretty` runs `gpg.program` whatever `log.showSignature` says; a `pretty.medium` alias cannot override the builtin; measured on git 2.53.0), and `-c diff.submodule=short` with `--ignore-submodules=dirty` after each op, so a nested repo's own drivers never run. A read is good only when `isStdoutTruncated` is false and its exit is 0 (the driver read: 0 or 1); the format must be exactly `sha1` or `sha256`; anything else denies with no op. `parseFilterDrivers` skips a two-level `filter.<key>` line. A recorded verdict is honoured only by a call of the tool it was recorded for. The once-per-session read cannot go stale from a sandbox: the git dir is a read-only bind in every sandbox and only fleetd writes it (DESIGN §6).
- **G464. Reader bounds beyond G458 (4b review, 2026-11-04 09:18, orchestrator).** The stream reader never throws: redaction is iterative and per fact, and a line that still fails becomes a redacted `malformed` fact. Its per-session id sets are bounded: tool-call and partial-message ids FIFO-capped at 2000, the usage-done set cleared at each `result`. When `model_usage_since_last_result` is absent, `usage`, `costUsd` and `costByModel` are all cumulative; 4h's G461 accounting takes the per-turn difference in that case. A fact can be deeper than `JSON.stringify` handles (about 4,000 levels): anything in 4e or 4h that stringifies a control frame or tool input (a log line, the gate, the `tool_calls` row) catches that error or caps the depth, and treats such a call as malformed (denied).
- **G465. The control host's stop and bounds (4e review, 2026-11-04 09:22, orchestrator).** Only `next` turns are paced; a `now` turn (the stop, G444) is written at once, ahead of a `next` turn still waiting (hold still defers it, G447). Unanswered callbacks are capped at 64 per process (`MAX_PENDING`); one past the cap is denied `claude.internal` without reaching the gate. A malformed callback with a request id is denied once; an `onHook` failure is denied with a fixed reason, rule `claude.internal`. After `close()` nothing but denies reaches stdin.
- **G466. 4h's test review rulings (2026-11-04 10:01, orchestrator).** (1) 4c's fake moves to the engine's real cost shape (cumulative `total_cost_usd` and `modelUsage`, per-turn `model_usage_since_last_result` by default, a flag to omit it); 4h's writer amends it. (2) A call denied by a stop keeps one `tool_calls` row, and that row records what the engine received: 4h rewrites the gate's row to verdict deny, rule `claude.stop` (a `toolCalls.markStopped(callId)` store method added in 4h, alone). (3) A `model` stop never denies the `fleet_handoff` it asks for: `denyPending` gains an optional `keep(call)` predicate (a small 4e amendment made in 4h, with a test in `control.test.ts`), and the model stop keeps `fleet_handoff` and `fleet_escalate`. (4) `usd_per_day` lands with 4h's `cost(account, usd)` on the meter, tested in `usage.test.ts`; the day is the UTC day and its total lives in memory, so a restart resets it (acceptable while `costUSD` on a subscription token is a stand-in figure; persisting it becomes required if it ever guards real spend, such as an API-key account). `markStopped(attempt, callId, { reason, tool, input })` sits on `AttemptRepo` and leaves exactly one row per call id whichever of the gate's row and the stop's arrives first. (5) §2.8 gains 4h's seams: `egress: Pick<EgressProxy, 'open'>`, `home`, test-only `debugFile`, `ClaudeLine.tools`, `log`, `transcriptHandoff(configDir, why, { frames, sessionId, secrets })`.
- **G467. 4h's implementation review rulings (2026-11-04 11:02, orchestrator).** The engine answers a call that fails its own input validation (`<tool_use_error>InputValidationError…`, measured on 2.1.318 with a settings hook; 4l confirms it for the wire hook) with an error result and no PreToolUse, so G432's lost-hook guard exempts exactly that marker: an `engine` row, no fault. Every other hook-less result stays a configuration fault. Every ending of a launch goes through one guarded path: a fault during a pending stop resolves the stop and leaves the ending to the stop's caller; a trip checks the same guard. Notes for 4k from the review: a down state's `until` can be `Infinity` (G460's "never open"); 4k treats it as "until a restart or a later event" and never serialises it (JSON makes it `null`). A fault during a trip ends as `attempt-failed loop`, which uses an attempt although the cause was fleetd's line; the owner may want `outage` there.
- **G468. 4k's test review rulings (2026-11-04 12:01, orchestrator).** A `token-file` launch refusal (a file present but with bad content) puts the account down auth-style with the refusal's text as the reason, cleared when the token file's mtime changes: no relaunch per tick, the engineer's `token-auth:<a>` issue. A usage fact for an account calls `AnthropicDowns.up()`, so a success resets the api backoff. Issues `token-auth:<a>`, `anthropic-cap:<a>` and `claude-version` go to the engineer.
- **G469. Follow-ups left from 4k (2026-11-04 12:50).** (a) The api backoff counts one step per report, so N agents failing in one outage raise it N steps (capped at 30 min); one step per probe round needs D1 in `down.test.ts` changed. (b) No loop tests yet for a refused-but-present token file's reason or the unconfigured-account cap suppression. (c) The `anthropic-mcp:<type>` issue is closed by hand. (d) The band and `status` (G439) have no reader of `AnthropicDowns` yet; a future one must not serialise `until: Infinity`. (e) `fleet deploy` (step 7) must pass `--claude-bin` and `--mod-dir`. (f) `engineerOf` exists in three places; move it to `config/`.
- **G470. 4l as built (2026-11-04 13:19, orchestrator; supersedes G454's names).** The live Anthropic files are gated on `FLEET_LIVE_ANTHROPIC=1` and read the token from `FLEET_LIVE_TOKEN_FILE` (no default; usually `~/.config/fleet/accounts/owner.token`, the file O1 makes), handed to `fleet token set` on stdin into a temp config dir. `npm run test:live` keeps setting only `FLEET_LIVE_ROUTER`: the Anthropic runs cost subscription usage, so they are opted into by hand. Gap A: once a token exists every Anthropic node runs on ClaudeBackend, so the live exit run puts `facts` on real haiku with a test prompt rather than the hand-written fact sheet (that path stays covered by `exit-run.int.test.ts`); proposed: under `--dev`, a `<config>/scripted/<type>.json` wins over a token. Gap B: `runners/evidence.ts` records each session's `<seq>.prompt.md` as a false "not a directory" skip; `evidence-claude.test.ts` pins that on purpose, so the fix (skip it silently, or capture it) flips that assertion.
