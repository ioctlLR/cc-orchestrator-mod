# Fleet orchestrator mod — design

Living document. Design settled 2026-10-09; spike done the same day (SPIKE.md); first design review folded in 2026-10-09.

## 1. Goal and principles

A Claude Code mod that turns an interactive session into a delegating orchestrator over a fleet of agents, some on Anthropic models, some on local models behind an OpenAI-compatible endpoint.

- The chat session discusses and assigns. It does not do the work. A tool allowlist on the chat session enforces this.
- Every agent gets only the tools, MCP servers and skills its type declares. The hub's main loop has no role, so it gets no tools.
- Approvals are human-only. No model, chat or router, can answer a permission ask.
- Only the chat session is long-lived from the user's point of view. Workers are one task attempt each. Router and judge are stateless over the task store. The hub is long-lived but its own model loop never runs.
- One permission path and one audit trail: every worker tool call, local or Anthropic, goes through the engine.
- Results reach the chat as digests, never raw transcripts.

## 2. Topology

```
 chat session(s)                      fleetd (Node 22 daemon)                 hub session
 ┌────────────────────┐   socket    ┌──────────────────────────┐   socket   ┌─────────────────────────┐
 │ fleet mod (client) │◄───────────►│ scheduler                │◄──────────►│ fleet mod (hub role)    │
 │  allowlist guard   │             │ task store (SQLite)      │            │  Anthropic executor:    │
 │  fleet_* tools     │             │ local agent loops        │            │   router, judge, Fable, │
 │  panes, band       │             │ pending-asks queue       │            │   Claude workers        │
 │  ask answering     │             │ endpoint monitors        │            │  tool/mcp proxy for     │
 └────────────────────┘             │ hub supervisor           │            │   local workers         │
   connects/disconnects             └───────────┬──────────────┘            │  no UI                  │
                                                │ OpenAI-compatible HTTP    └─────────────────────────┘
                                                ▼
                                   localhost:11434/v1 (llama-router) + future endpoints
 phase 2: a cloud messaging platform bot (Discord, Telegram or another) = another fleetd client (digests out, answers and approvals in, owner-only)
```

- **fleetd** is global: one per user, daemonized, outlives mod reloads and sessions. It owns the SQLite store, the scheduler, the local model loops, the pending-asks queue and the hub's lifecycle.
- **hub** is a Claude Code background session (`claude --bg -n fleet-hub --plugin-dir <release>/mod --plugin-dir <release>/mod-gate --model haiku --settings '{"pluginConfigs":{"fleet":{"options":{"role":"hub"}}}}'`, launched from a trusted directory) whose only job is to host the mod in `hub` role, because the session credential never leaves the engine. Its main loop is never prompted; all Anthropic work runs from `session.start` via `$.agent.spawn` and `$.model.complete`. Verified (SPIKE.md §1): it starts idle with no prompt, `session.start` fires at once, timers and a spawned child keep running, `$.agent.spawn` works from a timer. It survives chat sessions and fleetd restarts, is listed by `claude agents --json` (fleetd finds it by name there; `--session-id` is ignored by `--bg`), can be opened with `claude attach fleet-hub`, is restarted after an upgrade with `claude respawn`, and is continued under the same id with a bare `claude --bg --resume <full uuid>`, which restores its saved flags; passing any flag with `--resume` starts a copy instead. `--plugin-dir` folders are watched, so the mod hot-reloads there. A reload kills the tail and any in-flight call, so the production hub loads a pinned release copy (`~/.local/share/fleet/<version>/mod` and `.../mod-gate`), and only a dev hub (`fleet-hub-dev`, against its own fleetd socket) loads the repo folders. `--model haiku` only makes an accidental main-loop turn cheap; every agent type names its own model. The main loop has no tools and every delivery to the hub is consumed (§6, Hub main loop), so an accidental turn can do nothing.
- **fleet-gate** is a second, tiny plugin loaded beside the mod. The engine skips a plugin's own hooks on everything its own code raised, including every call in the loop of a worker it spawned, but another plugin's hooks run on those calls with `next.origin.plugin` naming the mod. So the mod acts and the gate judges: the gate's `tool.check` is the one permission policy for proxied calls and for fleet-spawned Claude workers.
- **chat sessions** are thin clients. Several may attach; none is special. A chat mod attaches with its `$.session.id()` and re-attaches whenever that id changes (`/clear` and `/new` fire `session.end` with `reason: 'clear'` and no `session.start` after it, so the mod re-reads the id on the next `turn.start`). Wakes are pulled, not pushed: the chat mod polls fleetd (§11), and fleetd hands each digest to the newest attached id for that project, holding it while no session is attached.
- **Why two processes.** The hub holds what only the engine has: the Anthropic credential, the built-in tools, the permission path and the subagent loop. fleetd holds what the mod sandbox cannot do: listen on a socket (nothing in `$` accepts a connection), stream HTTP (`$.http.fetch` is whole-body with a 30 s cap, shorter than one local-model turn), keep real storage (`$.store` 4 MiB, `$.fs` 4 MiB per file, no append), and keep a loop running through a mod reload or a hub respawn. Scheduling lives in fleetd because it is coupled to the local loops and must keep running while the hub restarts. Routing and judgement live in the hub because they are model calls.
- One mod codebase, role from `userConfig`: `client` or `hub`.
- **Work isolation**: one git worktree per pipeline root (one tests → implement → review ⇄ fix → done sequence), shared by its tasks in turn; the DAG keeps writers in a chain from overlapping. Merge runs in a per-repo integration worktree. Landing in the user's checkout is a separate, human-approved step (§4 Land).

## 3. Roles and models

| Role | Model | Lifetime | Scope | Runs where |
|---|---|---|---|---|
| chat | user-set (default Sonnet 5.5) | the session | global | chat session main loop |
| router | Haiku | stateless, per decision | global | hub, `$.model.complete`; short `$.agent.spawn` when it needs tools |
| project judge | Opus | stateless, per judgement | project | hub, `$.agent.spawn` |
| general judge | Opus | stateless, per judgement | global | hub, `$.agent.spawn` |
| escalation | Fable | per escalation | project | hub, `$.agent.spawn` |
| merge, land | none: a script the hub mod runs | per merge, per land | one per repo | hub mod, `$.process.spawn`; status to router |
| local workers | per agent type | one task attempt | project | fleetd loop, tools proxied via hub |
| Claude workers | per agent type | one task attempt | project | hub subagent, `cwd: <worktree>`, `permissionMode: dontAsk` |

Agent type sets the model. The task may carry `judge: project | general` to skip routing; otherwise the router picks.

Router tools: task create/status/cancel, worker start/status/stop, messaging, durable store. Project judge: read-only tools scoped to the project. General judge: read-only tools, unscoped. Workers: per type (§6).

## 4. Task model

### Record

```
task {
  id, project, parent?, deps[]            -- DAG; deps must reach `done`
  kind: spec | tests | judge-tests | implement | review | fix | judge-phase | merge | land | ask | custom
  agent_type, model, judge?: project | general
  state, attempt, max_attempts
  worktree, branch                        -- the pipeline root's
  spec, acceptance
  budget { tokens, active_ms, review_rounds }
  escalate_to: router | judge | fable | chat
  created_by: chat | router | task:<id>
  artifacts[], handoff
  timestamps
}
```

### States

`queued → ready → assigned → running → {done | failed | blocked | needs-input | needs-approval | escalated | cancelled}`

- `ready` when all deps are `done`; `blocked` when a dep failed and the router has not yet decided.
- `needs-input`: a semantic question for the user. Wakes chat.
- `needs-approval`: a tool call awaiting a human permission answer (§6). Shown in the pane, not a chat wake unless aged past a threshold.
- `escalated` carries the trigger; the router routes it up the ladder.

### Phase pipeline (default for a feature)

```
spec (router) → tests (local) → judge-tests (Opus) → implement (local)
   → review (local) ⇄ fix (local), bounded by review_rounds
   → judge-phase (Opus) → merge (script, §Merge) → land (script, on the user's approval, §Land)
```

An implement task may call `fleet_request_review`; the router appends review and fix nodes with deps. Every node of one pipeline works in the root's worktree on the root's branch, in DAG order.

### Merge

No agent. The hub mod runs a merge script with `$.process.spawn` (no 10-minute cap, unlike `$.process.run`), output redirected to a report file under the task, and reports `{ status, report_path }` to the router. On success the router marks the task done. On failure the router reads the report, through a summarisation subagent when it is large, and escalates to the project judge, which decides: a fix task, a rebase task, or chat. Script steps, in the repo's integration worktree (`worktrees/<repo-id>/_integration`, touched only by merges, one at a time): `git merge --no-commit` of the pipeline branch into the integration branch, the repo's test command from `merge.json` inside the worker sandbox (§6), commit if clean, abort otherwise. Worktrees share the repo's refs and objects, so nothing is fetched.

### Land

Integrated work reaches the user's checkout only on the user's approval. After a successful merge the land task waits in `needs-approval`, answered from the pane or `/fleet land <repo>`, which can also be run at any time. The hub mod runs the merge script in land mode, `git -C <repo> merge --ff-only <integration>`, only when the checkout is on the target branch from `merge.json` and `git status --porcelain` is empty. Otherwise it changes nothing and tells the user the branch is ready. It never touches a dirty tree, never makes a non-fast-forward merge in the checkout and never switches its branch. It runs in the checkout because git will not move a branch that is checked out in another worktree.

### Escalation

Ladder: local reviewer → router → judge → Fable → chat. Chat is woken only at the top of the ladder, on needs-input, or on a top-level completion.

Defaults: 3 review/fix rounds, 2 attempts per task, 45 min of active time per local task. Active time is the time the endpoint spends serving the task's requests plus the task's own tool runs; queueing for a slot, swaps, and parking in `needs-approval` or `needs-input` do not count.

Triggers: rounds exhausted; tests still failing after attempts; worker self-reports; out-of-policy need; context budget hit without a clean handoff; active-time limit; loop detection (below).

### Loop detection (fleetd watches the local loop's stream)

- A call sequence (names + normalised inputs) of length 1 to k repeated r times in a row while the worktree's file-tree hash stays unchanged. fleetd recomputes the hash after every call that can change files. This covers a single repeated call, an Edit/Write that changes nothing, and a test loop that fails the same way with no fix in between; re-running tests after a real edit is not a loop.
- Same tool error N times in a row.
- Thinking or output run past 16k tokens with n-gram repetition above a threshold.
- No new artifact or diff over X minutes of active time (backstop).

On trigger: cut the stream, record the handoff, mark the attempt failed with the trigger, let the scheduler decide retry or escalate. The front-end's own `/status.reasoning_recoveries` counter is logged alongside.

Thresholds: sequences up to k = 4 calls repeated r = 3 times (starting values, to tune), error streak 4, 10 min of active time with no new diff or artifact; all of them and the n-gram window live in `loops.json`.

## 5. Scheduler

Endpoints are the unit of capacity. Each endpoint has models, a per-model `slots` from config (discovery does not publish it), and a live monitor.

- **llama-router** (`localhost:11434`): a semi-custom front-end over llama.cpp, not Ollama and not llama-swap. One model loaded, one slot. Live state from `/props` (loaded model, `total_slots`, `n_ctx`), `/status` (`busy`, `queued`, `phase`, `reasoning_recoveries`), `/slots`. `/api/version`, `/api/tags` and `/api/show` work; `/api/chat`, `/api/generate` and `/api/ps` do not. Swapping and queuing are the endpoint's; a load/unload endpoint exists but fleetd never calls it. llama-router also owns KV-cache handling across swaps, keyed on the conversation id below; save and restore across swaps is designed on the router side (§15).
- **Conversation id**: every agent session fleetd runs against a non-Anthropic endpoint, local or a cloud API, gets its own unique opaque id, sent as `X-Conversation-Id` on each request so the endpoint can correlate and timestamp that conversation's requests. A session that takes over from a failed one is a new session with a new id. Anthropic agents run in the hub on the engine's own client, which has its own logic for this.
- **Swap on idle, with a short grace**: fleetd holds back work for model B only for a short grace period while model A's running tasks are between requests (a tool run, a proxied call), never until A fully drains, so agents waiting on B do not sit idle for long. The model with the most ready work (then priority) goes next; phases still tend to batch by model.
- **Per-model limits** from config: `max_parallel` active tasks and `max_total` assigned tasks, parked ones included. Tasks interleave freely on a slot while their contexts are under `interleave_max_tokens`; above it a task keeps the slot for consecutive turns until it blocks on something long (a tool run, an approval), because interleaving large contexts on one slot re-prefills them every turn.
- Ready tasks grouped by model; within a model, priority then age.
- **Anthropic** is an endpoint too (`api: anthropic`), limited by spend rather than slots. The hub reports token usage per call (`$.model.complete` results, `turn.complete`) to fleetd, which records it per model and per window. Config sets a rate and caps per window in weighted tokens (per-model weights; a subscription credential's limits are rate windows, not dollars). Levers as usage nears a cap, in order:
  1. Pacing: a delay of about a second before each send and after each response, scaled up with usage. The hub mod sleeps around `$.model.complete` and spawns; for a Claude worker's own turns, the gate sleeps before answering the worker's `tool.check`, which delays its next request (well inside the 10 s hook budget).
  2. Slower starts: new Anthropic tasks start at a reduced rate.
  3. Steering: the router prefers an agent type's `local_equivalent` for new starts.
  4. Hard cap: new Anthropic starts queue, in-flight work finishes, and the chat is told.
- fleetd records observed load time and throughput per model as scheduler tie-breakers.

## 6. Tool proxy and permissions

Local workers never touch tools. The loop in fleetd emits a tool call; the hub mod runs it with `$.tool.call` or `$.mcp.call` and returns the result.

Constraints that shape this: `$.http.fetch` times out at 30 s and a hook has a 10 s budget. Nothing in the mod blocks on a human. Facts verified in the spike (SPIKE.md §2): a plugin's own hooks never see its own calls or its spawned workers' loops, so the gate plugin judges them; the engine replaces any `tool_use_id` the mod passes with `toolu_plugin_<hex>`; a hook `allow` overrides an engine `ask`, so no dialog ever opens for an approved call and no `--add-dir` is needed; a hook `deny` overrides a settings allow rule; `$.agent.spawn` and `$.session.send` are `Agent` and `SendMessage` tool calls underneath and pass through the same gate.

- **Who the gate is judging.** `next.origin.plugin === 'fleet'` marks a fleet-originated call. With `agentId` absent it is a proxied call the mod made for a local worker; with `agentId` set it is a fleet-spawned Claude worker's own call. Any other origin is the chat's model and gets the engine's verdict beneath, tightened by the chat guard; the hub's main loop has no tools (Hub main loop, below).
- **Correlating a proxied call** cannot use ids. fleetd holds every pending proxied request it asked the mod to run; the gate confirms the engine's call matches one of them by tool and input over the socket (a local round trip, measured at tens of milliseconds) and gets that task's policy back. A call that matches nothing pending is denied. The match must be unique; when several pending requests match, the strictest of their policies applies. A matched request is consumed, so it cannot approve a second call.
- **At-most-once delivery.** fleetd marks a proxied request `dispatched` when it hands it to the hub. A dispatched request whose result never arrives (hot reload, hub respawn) is never re-sent: the worker gets a tool error saying the call was interrupted and its effect is unknown.
- **Correlating a worker's call** uses `agentId`: the mod records `agentId → task` in fleetd at spawn, and the gate asks fleetd for that task's agent-type policy.
- **Policy per agent type**, evaluated in the gate's `tool.check`: `allow` for file tools whose resolved real path is inside the task's worktree and for Bash matching the type's command-prefix allowlist; `deny` for out-of-policy; `needs-human` for the grey zone. `Agent` and `SendMessage` are allowed only for the mod's own calls (`agentId` absent) that match a pending spawn or send in fleetd, and `Agent` only for `fleet:*` types; a worker loop (`agentId` set) gets neither.
- **Grey zone, local worker**: the gate returns `deny` with reason `pending approval <ask>`. The mod's `$.tool.call` resolves `{ deny }`, fleetd parks the task in `needs-approval`, and on approval replays the same request, which the gate now allows. The worker's transcript never sees the deny. Denial on answer or timeout becomes a normal tool error.
- **Grey zone, Claude worker**: the engine's loop cannot be paused; a gate deny reaches the model as a tool error (verified). The worker runs `permissionMode: dontAsk` so nothing can reach a dialog in a detached hub. For what policy marks needs-human, the deny reason tells the worker to end its turn with `awaiting-approval`; the hub sees `turn.complete`, the task parks, and approval resumes the worker by message (`$.session.send({ to: { agentId } })`).
- Claude workers get `AskUserQuestion` and `ExitPlanMode` in `disallowedTools`, since a headless hub cannot answer them. `fleet_ask` replaces them and goes through `needs-input`.
- **Bash sandbox**: a command-prefix allowlist cannot confine a worker that can write files, since a test runner runs whatever the worker wrote, so every worker Bash command runs inside bubblewrap. Mounts: the worktree read-write; the repo's git dir read-write for commits, with its `config` and `hooks` read-only; the rest of the filesystem read-only; no network unless the type declares `network`. The wrapper also sets the cwd, since the Bash tool has no `cwd` input and every call starts in the hub's cwd. The mod wraps proxied commands; for a Claude worker the gate's `tool.call` rewrites the model's command into the same wrapper (§15). The merge script's test run uses the same wrapper over the integration worktree.
- **Bash policy**, on top of the sandbox, checks the worker's original command: the type's command-prefix allowlist; `cd` and `git config` denied; any absolute or `..` path must resolve inside the worktree. A global `diagnostics` prefix set (`rocm-smi`, `nvidia-smi`, `df`, `free`, `ps`, `uptime`) is available to types that declare it, outside project scope. The gate's `allow` means the engine's compound-command prompt never fires.
- Read-only types (judges) get Read, Grep, Glob with path checks and Bash limited to `git log|diff|show|status` and the diagnostics set if declared.
- MCP: servers listed in the mod's manifest, connected with `$.mcp.connect` on demand; per type an allowlist of `server:tool`.
- Skills: `AgentSpec.skills` for Claude workers; for local workers fleetd injects the skill markdown into the system prompt from the config skills dir.
- Who answers an ask: a semantic question (`needs-input`) is answered through an attached chat (the chat model's `fleet_answer`, the pane or `/fleet answer`). A permission ask (`needs-approval`) is answered only by a human: the pane or `/fleet approve|deny`, and in phase 2 a messaging-platform bot restricted to the owner's user id. A timeout policy denies and escalates either kind.
- **SendMessage guard.** The built-in SendMessage tool stays available because the engine's own subagent plumbing uses it, so misuse is caught at the event instead: a `session.send` hook in both roles refuses every model-originated send (`e.origin.kind: 'model'`), from a fleet loop or from the chat session, answering `{ isDelivered: false, reason }`. Plugin-originated sends (the mod's worker resumes) pass, and the gate still checks them against fleetd's pending sends.
- **Hiding fleet types.** `agent.offer` answers `{ isOffered: false }` for every `fleet:*` type in both roles, so no model can spawn a fleet agent through the Agent tool; only the hub mod's `$.agent.spawn` does.
- **Hub main loop.** It has no role and gets no tools. The hub is launched with its built-in tools restricted to none if that leaves intact the pool `$.tool.call` and worker `tools` lists draw from (§15); otherwise a hub-role `tool.call` guard denies every model-originated call without an `agentId`. The hub's `session.receive` consumes every delivery, since any local session can send to it.

### Minimal context for local workers

Local models are smaller and slower, so a worker starts with the least context that lets it do the task:

- fleetd builds the system prompt from scratch, stable parts first so tasks of one type share a cached prefix: role, the skill text the type declares, then the tool schemas. The task spec and acceptance, the worktree path and the handoff note if any go in the first user turn. No engine prompt, no CLAUDE.md, no environment block.
- Tool schemas are the type's few tools only, with descriptions rewritten short for the model; the engine's built-in descriptions are long and Claude-tuned and are never forwarded verbatim.
- No preloaded transcript.
- Reasoning effort per model from `quirks` (A3B only accepts `high`).

Claude workers in the hub get the equivalent: `AgentSpec.prompt` replaces the system prompt whole, `omitClaudeMd: true`, a short `tools` list, and the hub session launched with `--exclude-dynamic-system-prompt-sections`, `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1`, `CLAUDE_CODE_DISABLE_BUNDLED_SKILLS=1`, `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, and `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` sized to the fleet. The variable that drops the Claude Code marker is still unidentified (§15).

## 7. Context management

- **Workers** are one attempt. At a configurable fraction of the model's context the worker writes a handoff note and stops; the next attempt opens with it. Local workers carry a task-local transcript only, persisted to SQLite turn by turn, so a parked task survives a fleetd restart.
- **Router** has no transcript to compact: every decision is one call whose input is assembled from the task store to a fixed budget (`router.input_tokens`, default 8k). What goes in, in order of priority: the task record, its parent chain as one-line summaries, sibling states, the latest handoff or report, the fleet-wide summary (counts per state, endpoint state), and only then any excerpt. Anything larger than its share of the budget (a long review history, a big merge report) reaches the router as a summary produced by a summarisation task on Flash-Next or Haiku, with a pointer to the full artifact. When a decision needs tools (reading a report, listing a worktree), the router runs as a short `$.agent.spawn` with the router tools; that run is one-shot, its transcript is discarded, and its conclusion is written back into the task record so the next call starts from the record, never from the run.
- **Judge** carries nothing between calls either. A judge call gets diff, tests, spec and review history, compacted to a size budget by Flash-Next summarisation when needed.
- **Chat** gets one batched digest turn via `$.prompt.submit` per wake. The router composes digests (Haiku, short). Full artifacts stay in the store; `fleet_result` pulls detail.
- **Chat compaction** is the one long-lived context. The chat mod hooks `session.compact` and adds instructions to keep open task ids, pending asks and the project list, and re-injects a fresh fleet summary from fleetd after the compaction so nothing about the fleet depends on the summary's accuracy.
- **Claude worker handoffs** are built from `$.session.messages({ agentId })` by the hub mod at `turn.complete`, so a worker that stopped without writing one still leaves a usable note.
- **Hub** main context never grows: no prompts are sent to it and every delivery is consumed.

## 8. Storage

- SQLite in fleetd (`node:sqlite`): tasks, attempts, agent sessions (each with its opaque conversation id), local transcripts, tool-call log with dispatch state, asks, artifacts index, endpoint observations, Anthropic usage per model and window, agent-type registry snapshot.
- Worktrees under `~/.cache/fleet/worktrees/<repo-id>/<root-task>`, plus one `<repo-id>/_integration` per repo (outside the main tree so git never sees them as untracked); artifacts and reports under `~/.cache/fleet/tasks/<task>/`.
- Pinned release copies of the two plugins, for the production hub, under `~/.local/share/fleet/<version>/`.
- Config in `~/.config/fleet/` (§12); secrets in the mod's `userConfig` sensitive fields. Endpoint keys for remote endpoints reach fleetd from the hub mod's `options` at `attach`, held in memory only, never written by fleetd. The local endpoint needs none.
- `$.store` holds only mod-local settings and the socket path. `$.state` holds pane state.

## 9. UI (client role only)

- `AbovePrompt` band: `fleet: 3 running · 2 queued · 1 ask · llama-router: Flash-Next busy`.
- `/fleet` pane: task tree for the current project with state, agent type, model, attempt, age; global summary header; hotkeys for detail, answer, approve/deny, land, cancel, retry.
- Task detail pane: spec, state history, last tool calls, handoff, artifacts.
- Toasts for escalations and new asks. `$.ui.status` for fleetd connection state.
- Commands: `/fleet`, `/fleet status`, `/fleet answer <id> <text>`, `/fleet approve|deny <ask>`, `/fleet land <repo>`, `/fleet cancel <id>`, `/fleet endpoints`.

## 10. Mod tools

Chat and router: `fleet_assign`, `fleet_status`, `fleet_result`, `fleet_answer`, `fleet_cancel`. There is no approve or land tool: those are the user's, through the pane and `/fleet`.
Workers (via proxy): `fleet_escalate`, `fleet_request_review`, `fleet_ask`, `fleet_handoff`.

Chat-session allowlist: `fleet_*`, Read, Grep, Glob, WebSearch, WebFetch. Everything else, SendMessage and ListAgents included, is denied with a reason that says to assign it. Denied tools cannot be hidden, so a `tool.describe` hook rewrites their descriptions to say they are delegated here, and a `prompt.compose` hook appends an orchestrator section to the chat's system prompt: what the fleet is, how to assign, that it must not do the work itself.

## 11. Mod ⇄ fleetd protocol

Three channels, each used for what it is good at.

1. **Requests, mod → fleetd**: JSON over the Unix socket with `$.http.fetch({ socketPath })`. Every call is short (well under the 30 s fetch limit).
   - client: `attach`, `create_task`, `cancel`, `answer`, `approve`, `deny`, `land`, `status`, `result`, `poll_wakes`. The chat mod calls `poll_wakes` from a `$.clock.every` poll; due digests come back and the mod posts them as one batched turn with `$.prompt.submit`.
   - hub: `attach { role: hub }`, `tool_result`, `anthropic_result`, `usage`, `heartbeat`, `merge_report`, `land_report`.
2. **Push, fleetd → hub**: the hub mod spawns a small tail client (`$.process.spawn(["node", "fleet-tail.js"])`) from `session.start` and reads events off its stdout for the session's life: `tool_call`, `anthropic_call`, `resume`, `run_merge`, `run_land`. The engine's own example shows a child kept for the session's life this way. The tail dies on a hot reload and is respawned; fleetd re-sends events not yet dispatched, and never re-sends a dispatched tool call (§6, At-most-once delivery). A `$.clock.every` poll of `poll_work` is the fallback when the tail is down.
3. **Session to session**, for one thing only: resuming a parked Claude worker with `$.session.send({ to: { agentId } })`. Chat wakes are pulled over channel 1 and the hub already has a push channel, so nothing is sent between the chat and the hub. The send is a `SendMessage` tool call underneath, allowed by the gate only when it matches a pending send in fleetd. Deliveries arrive wrapped in `<cross-session-message ...>` (SPIKE.md §4); the sender's `plugin` claim is not authenticated, so nothing is keyed on it.

**Messaging is mod-provided throughout.** No model in the fleet uses the built-in SendMessage or ListAgents for fleet traffic: the chat allowlist denies both, workers get `fleet_*` tools, and every message is a fleetd record. The mod uses `$.session.send` only to resume workers, always by `agentId` from fleetd's records, never by display name. A send to a worker that is gone fails at the mod, and fleetd fails the attempt with a handoff from the tool-call log.

## 11a. How things get launched

| What | Launched by | Mechanism | Lifetime |
|---|---|---|---|
| fleetd | systemd user unit (`fleetd.service`), or the client mod on `session.start` when the socket is dead: `$.process.run(["setsid", "node", "fleetd.js", "--daemon"])`, the child detaching and the parent exiting at once | detached daemon | until stopped |
| hub session | fleetd, from a trusted directory, via `claude --bg -n fleet-hub --plugin-dir <release>/mod --plugin-dir <release>/mod-gate --model haiku --permission-mode default --settings <role=hub>` plus the main-loop tool restriction (§6, Hub main loop); fleetd reads the new id from `claude agents --json` by name and stores it; health from the hub's socket heartbeat | Claude Code's own background-session manager, not a child of fleetd | fleetd re-launches with a bare `claude --bg --resume <full uuid>` (saved flags restored) when the heartbeat stops; in-flight Claude workers die with it and their attempts are failed with a handoff from the tool-call log |
| router / judge call | hub mod, from a `$.clock.every` poll that found `anthropic_call` work | `$.model.complete` (tool-less) or `$.agent.spawn` of a `fleet:*` type with `background: true` | one call or one subagent run |
| Claude worker | hub mod, same poll | `$.agent.spawn({ subagentType: "fleet:<type>", prompt, name, cwd: worktree })`; spawn resolves at once because the type is `background`; result arrives on `turn.complete` by `agentId`; a parked worker is resumed by `$.session.send({ to: { agentId } })` | one task attempt |
| local worker | fleetd | an in-process async loop against the endpoint; tools proxied to the hub via `poll_work` | one task attempt |
| merge and land script | hub mod; land only on the user's approval | `$.process.spawn`, output to a report file; merge tests inside the sandbox | one run |

A plugin cannot start a teammate (`isTeammate` is pinned to the Agent tool's own call), which is one more reason the hub is a session of its own rather than an agent inside one.

## 12. Config (`~/.config/fleet/`)

- `endpoints.json`: `{ name, base_url, api: openai | anthropic | ollama, key_ref?, discovery: static | dynamic, models: [{ id, slots, max_parallel, max_total, interleave_max_tokens, ctx_budget_fraction, speed_class, quality_class, roles[], quirks{}, token_weight? }] }`. Discovery fills context length, max output, reasoning levels, tool support; config adds the rest. Live in v1 for the Anthropic endpoint: `rate { rpm?, tpm? }`, `budget { windows: [{ span_s, weighted_tokens }], usd_per_day? }`, `pacing { base_ms, max_ms }`, per-model `token_weight`. Later-phase fields, reserved now: `access: key | oauth | free`, `refresh_s` for a dynamic model list.
- `agents/<type>.json`: `{ name, model: endpoint/id, system_prompt_file, tools[], bash_prefixes[], diagnostics?: true, network?: true, mcp: ["server:tool"], skills[], effort, budget, scope: project | global, local_equivalent?: <type> }`.
- `skills/<name>.md` for local workers.
- `loops.json`: detection thresholds. `merge.json`: per-repo test command, integration branch and land target branch.

Initial local characterization:

| Model | ctx | Role | Notes |
|---|---|---|---|
| Qwen3.6-35B-A3B | 200k | fast triage, cheap review | reasoning fixed `high` |
| Qwen3.8-Flash-Next | 131k | smartest local: review, tests, hard implement | ~2x speed of next |
| Qwen3.8-27B | 200k | implementer | ~1k tok/s prefill, ~40 tok/s decode, image input |
| Qwen3-Coder-Next | 200k | unused | slow, weak |

## 12a. Repo layout and testing

```
cc-orchestrator-mod/
  DESIGN.md
  mod/                 the Claude Code mod (both roles): acts, never judges its own calls
    .claude-plugin/plugin.json   userConfig: role, fleetd socket, secrets
    hooks/hooks.json, hooks/register.ts, hooks/*.ts
    types/index.d.ts   $.state contract
    *.test.ts          run with `claude plugin test mod/`
  mod-gate/            the sibling gate plugin: tool.check policy for fleet-originated calls
    .claude-plugin/plugin.json, hooks/register.ts, *.test.ts
  fleetd/              Node 22 daemon
    src/               scheduler, store, loops, socket, tail client, merge script
    test/
  config.example/      endpoints.json, agents/, skills/, loops.json, merge.json
  systemd/fleetd.service
```

- The mod is developed from the repo with `--plugin-dir mod/` on a dev hub (`fleet-hub-dev`, its own fleetd socket) and a chat session, so edits hot-reload in both; the production hub runs a pinned release copy. Validate with `claude plugin validate mod/` and type-check with `tsc -p mod/` once the engine has laid its types beside it.
- Mod behaviour is tested with `claude plugin test`: the allowlist guard, the `tool.check` policy, deny-and-replay, `session.send` and `session.receive` handling, the pane under `terminal` and `desktop`.
- fleetd is tested with Node's test runner against an in-memory SQLite and a fake endpoint that mimics `/v1/models`, `/props`, `/status` and streaming chat completions, including swap latency.
- End to end: the §14 spike, then one real feature through the full phase pipeline on a scratch repo.

## 12b. Later phases

- A cloud messaging platform client (Discord, Telegram or another) for digests, answers and approvals, owner-only.
- More endpoints: budgeted paid APIs, endpoints with a dynamic free-model list and changing access, Ollama-API hosts. The rate, budget and pacing levers built for the Anthropic endpoint in v1 extend to them, and they get `X-Conversation-Id` like the local endpoint.
- More than one model resident on the local endpoint; `slots` per model and the swap rule generalise to a per-endpoint capacity set.
- Model benchmarking tasks that refresh `speed_class` and `quality_class` from observed throughput and review outcomes.

## 13. API constraints that shaped this (Claude Code 2.1.295)

- `$.agent.spawn` / `$.model.complete` use the session's own Anthropic client; no per-agent endpoint. Hence fleetd owns local loops and a hub session owns Anthropic work.
- Hook budget 10 s; `$.http.fetch` 30 s and non-streaming. Hence polling everywhere and nothing blocks on a human.
- `$.process.spawn` children die on hot reload; fleetd is daemonized and reconnected over `socketPath`.
- `$.store` is 4 MiB total; `$.fs` 4 MiB per file, no append. Hence SQLite.
- Tools cannot be hidden from a model, only denied and re-described; `agent.offer` hides fleet agent types from the Agent tool.
- `tool.check` answers allow/deny per call; `AskUserQuestion`-class tools cannot be dismissed by a hook.
- A detached background session has no one at its surface: an `ask` that reaches the dialog blocks that call until someone attaches, while timers and other work continue. The hub never lets one reach it.
- `session.receive` can `{ consumed }` a delivery so it never reaches the model; `$.process.spawn` can keep a child for the session's life and stream its output, but the child dies on hot reload.
- A plugin's own hooks are skipped on every event its own code raised, including the whole loop of a worker it spawned (`re-entry ... origin fleet` in the debug log). Another plugin's hooks run there as `nested in <plugin>` with `next.origin` naming it.
- `$.tool.call` ignores a supplied `tool_use_id`; `$.agent.spawn` is an `Agent` tool call; `$.session.send` is a `SendMessage` tool call. All three pass through `tool.check`.
- `--bg` ignores `--session-id`; `--resume` with flags or a short id starts a copy.

## 14. Spike (done 2026-10-09)

All four items ran against the real engine and the real endpoint; results and numbers are in SPIKE.md. The spike code stays in `mod/`, `mod-gate/` and `fleetd/` as the starting point for the real implementation.

## 15. Open questions

To verify against the engine at the start of the step that needs it (§16):

- Resuming a finished background worker with `$.session.send({ to: { agentId } })`.
- `$.session.messages({ agentId })` for handoffs.
- Whether `$.agent.spawn`'s `cwd` sets a worker's Bash cwd (moot if the next item holds, since the sandbox wrapper sets it).
- Whether the gate's `tool.call` may rewrite a Claude worker's Bash input into the sandbox wrapper. If not, Claude worker types need another sandbox route before they get Bash.
- Whether a launch-time restriction of the hub's built-in tools leaves intact the pool `$.tool.call` and worker `tools` lists draw from.
- The usage fields on `$.model.complete` results and `turn.complete`.
- `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` behaviour, and the variable that drops the Claude Code marker (`CLAUDE_CODE_ATTRIBUTION_HEADER` and `CLAUDE_CODE_SIMPLE` are the nearest candidates in this build).

Outside this repo: llama-router's session correlation and KV-cache save and restore across swaps, keyed on `X-Conversation-Id`, being designed on the router side.

## 16. Implementation order

Each step ends with something runnable and tested before the next starts.

1. **fleetd core**: config loading (`endpoints.json`, `agents/*.json`, `loops.json`, `merge.json`), endpoint discovery and monitors, SQLite schema (tasks, attempts, deps, transcripts, tool calls with dispatch state, asks, events, observations, usage), task DAG and state machine, socket API, tail client. Fake-endpoint tests.
2. **fleetd local loop**: streaming OpenAI-compatible loop with per-type system prompt (stable prefix first) and trimmed tool schemas, `X-Conversation-Id` per agent session, proxied tool calls with at-most-once delivery, bubblewrap wrapper, loop detection on file-tree hashes, active-time accounting, handoff on budget, scheduler with swap grace, per-model limits and observations.
3. **mod hub role and mod-gate, together**, since nothing runs in a detached hub without the gate. First verify the §15 engine items. Hub: main-loop tool restriction, attach and heartbeat, tail reader with poll fallback, proxied-call executor, Anthropic executor (router calls, judge spawns, Claude worker spawns, resume by message), usage reporting and pacing, `agentId → task` registration, merge and land script runner, `session.receive` consumer. Gate: policy from fleetd (unique pending-call match, `agentId` lookup), `Agent` and `SendMessage` rules, Bash wrapper rewrite and policy, pacing delay, `.catch` fail-closed, `claude plugin test` coverage.
4. **mod, client role**: allowlist guard, `prompt.compose` and `tool.describe`, `fleet_*` tools, re-attach on `/clear`, `session.compact` hook, wake polling and digest handling.
5. **UI**: band, `/fleet` pane and task detail, commands (approve, deny and land among them), toasts.
6. **Launchers**: fleetd systemd unit and in-mod fallback, release copy for the production hub, hub launch and resume from fleetd, `config.example/`.
7. **End to end**: one real feature through the phase pipeline on a scratch repo, then the first real task.
