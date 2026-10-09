# Fleet orchestrator mod — design

Living document. Design settled 2026-10-09 pending the §14 spike.

## 1. Goal and principles

A Claude Code mod that turns an interactive session into a delegating orchestrator over a fleet of agents, some on Anthropic models, some on local models behind an OpenAI-compatible endpoint.

- The chat session discusses and assigns. It does not do the work. A tool allowlist on the chat session enforces this.
- Every agent gets only the tools, MCP servers and skills its type declares.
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
- **hub** is a Claude Code background session (`claude --bg -n fleet-hub --plugin-dir <mod> --plugin-dir <mod-gate> --model haiku --settings '{"pluginConfigs":{"fleet":{"options":{"role":"hub"}}}}'`, launched from a trusted directory) whose only job is to host the mod in `hub` role, because the session credential never leaves the engine. Its main loop is never prompted; all Anthropic work runs from `session.start` via `$.agent.spawn` and `$.model.complete`. Verified (SPIKE.md §1): it starts idle with no prompt, `session.start` fires at once, timers and a spawned child keep running, `$.agent.spawn` works from a timer. It survives chat sessions and fleetd restarts, is listed by `claude agents --json` (fleetd finds it by name there; `--session-id` is ignored by `--bg`), can be opened with `claude attach fleet-hub`, is restarted after an upgrade with `claude respawn`, and is continued under the same id with a bare `claude --bg --resume <full uuid>`, which restores its saved flags; passing any flag with `--resume` starts a copy instead. `--plugin-dir` folders are watched, so the mod hot-reloads there. `--model haiku` only makes an accidental main-loop turn cheap; every agent type names its own model.
- **fleet-gate** is a second, tiny plugin loaded beside the mod. The engine skips a plugin's own hooks on everything its own code raised, including every call in the loop of a worker it spawned, but another plugin's hooks run on those calls with `next.origin.plugin` naming the mod. So the mod acts and the gate judges: the gate's `tool.check` is the one permission policy for proxied calls and for fleet-spawned Claude workers.
- **chat sessions** are thin clients. Several may attach; none is special. A chat mod attaches with its `$.session.id()` and re-attaches whenever that id changes (`/clear` and `/new` fire `session.end` with `reason: 'clear'` and no `session.start` after it, so the mod re-reads the id on the next `turn.start`). fleetd addresses wakes to the newest attached id for that project and queues the digest if no session is attached.
- **Why two processes.** The hub holds what only the engine has: the Anthropic credential, the built-in tools, the permission path and the subagent loop. fleetd holds what the mod sandbox cannot do: listen on a socket (nothing in `$` accepts a connection), stream HTTP (`$.http.fetch` is whole-body with a 30 s cap, shorter than one local-model turn), keep real storage (`$.store` 4 MiB, `$.fs` 4 MiB per file, no append), and keep a loop running through a mod reload or a hub respawn. Scheduling lives in fleetd because it is coupled to the local loops and must keep running while the hub restarts. Routing and judgement live in the hub because they are model calls.
- One mod codebase, role from `userConfig`: `client` or `hub`.
- **Work isolation**: one git worktree per task under the project. Merge is its own task.

## 3. Roles and models

| Role | Model | Lifetime | Scope | Runs where |
|---|---|---|---|---|
| chat | user-set (default Sonnet 5.5) | the session | global | chat session main loop |
| router | Haiku | stateless, per decision | global | hub, `$.model.complete`; short `$.agent.spawn` when it needs tools |
| project judge | Opus | stateless, per judgement | project | hub, `$.agent.spawn` |
| general judge | Opus | stateless, per judgement | global | hub, `$.agent.spawn` |
| escalation | Fable | per escalation | project | hub, `$.agent.spawn` |
| merge | none: a script the hub mod runs | per merge | one per repo | hub mod, `$.process.spawn`; status to router |
| local workers | per agent type | one task attempt | project | fleetd loop, tools proxied via hub |
| Claude workers | per agent type | one task attempt | project | hub subagent, `isolation: worktree`, `permissionMode: auto` |

Agent type sets the model. The task may carry `judge: project | general` to skip routing; otherwise the router picks.

Router tools: task create/status/cancel, worker start/status/stop, messaging, durable store. Project judge: read-only tools scoped to the project. General judge: read-only tools, unscoped. Workers: per type (§6).

## 4. Task model

### Record

```
task {
  id, project, parent?, deps[]            -- DAG; deps must reach `done`
  kind: spec | tests | judge-tests | implement | review | fix | judge-phase | merge | ask | custom
  agent_type, model, judge?: project | general
  state, attempt, max_attempts
  worktree, branch
  spec, acceptance
  budget { tokens, wall_ms, review_rounds }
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
   → judge-phase (Opus) → merge (script, §Merge)
```

An implement task may call `fleet_request_review`; the router appends review and fix nodes with deps.

### Merge

No agent. The hub mod runs a merge script with `$.process.spawn` (no 10-minute cap, unlike `$.process.run`), output redirected to a report file under the task, and reports `{ status, report_path }` to the router. On success the router marks the task done. On failure the router reads the report, through a summarisation subagent when it is large, and escalates to the project judge, which decides: a fix task, a rebase task, or chat. Script steps: fetch, `git merge --no-commit` into the integration branch, the repo's test command from `merge.json`, commit if clean, abort otherwise.

### Escalation

Ladder: local reviewer → router → judge → Fable → chat. Chat is woken only at the top of the ladder, on needs-input, or on a top-level completion.

Defaults: 3 review/fix rounds, 2 attempts per task, 45 min wall-clock per local task.

Triggers: rounds exhausted; tests still failing after attempts; worker self-reports; out-of-policy need; context budget hit without a clean handoff; wall-clock; loop detection (below).

### Loop detection (fleetd watches the local loop's stream)

- Identical tool call (name + normalised input) N times in the last M calls.
- Same tool error N times in a row.
- Edit/Write that produces no diff, repeated.
- Thinking or output run past 16k tokens with n-gram repetition above a threshold.
- Test loop with byte-identical failure output across attempts.
- No new artifact or diff over X minutes of wall-clock.

On trigger: cut the stream, record the handoff, mark the attempt failed with the trigger, let the scheduler decide retry or escalate. The front-end's own `/status.reasoning_recoveries` counter is logged alongside.

Thresholds (approved): identical call 3 of the last 6, error streak 4, 10 min with no new diff or artifact; n-gram window stays configurable in `loops.json`.

## 5. Scheduler

Endpoints are the unit of capacity. Each endpoint has models, a per-model `slots` from config (discovery does not publish it), and a live monitor.

- **llama-router** (`localhost:11434`): a semi-custom front-end over llama.cpp, not Ollama and not llama-swap. One model loaded, one slot. Live state from `/props` (loaded model, `total_slots`, `n_ctx`), `/status` (`busy`, `queued`, `phase`, `reasoning_recoveries`), `/slots`. `/api/version`, `/api/tags` and `/api/show` work; `/api/chat`, `/api/generate` and `/api/ps` do not. Swapping and queuing are the endpoint's; a load/unload endpoint exists but fleetd never calls it.
- **Swap-on-idle**: fleetd submits for model B only when model A has no runnable work and no in-flight requests. When A drains, the model with the most ready work (then priority) is released. An agent waiting on a model other than the loaded one is idle by definition, so phases batch by model.
- Ready tasks grouped by model; within a model, priority then age.
- Anthropic agents are not endpoint-constrained.
- fleetd records observed load time and throughput per model as scheduler tie-breakers.

## 6. Tool proxy and permissions

Local workers never touch tools. The loop in fleetd emits a tool call; the hub mod runs it with `$.tool.call` or `$.mcp.call` and returns the result.

Constraints that shape this: `$.http.fetch` times out at 30 s and a hook has a 10 s budget. Nothing in the mod blocks on a human. Facts verified in the spike (SPIKE.md §2): a plugin's own hooks never see its own calls or its spawned workers' loops, so the gate plugin judges them; the engine replaces any `tool_use_id` the mod passes with `toolu_plugin_<hex>`; a hook `allow` overrides an engine `ask`, so no dialog ever opens for an approved call and no `--add-dir` is needed; a hook `deny` overrides a settings allow rule; `$.agent.spawn` and `$.session.send` are `Agent` and `SendMessage` tool calls underneath and pass through the same gate.

- **Who the gate is judging.** `next.origin.plugin === 'fleet'` marks a fleet-originated call. With `agentId` absent it is a proxied call the mod made for a local worker; with `agentId` set it is a fleet-spawned Claude worker's own call. Any other origin is the chat's or the hub main loop's model and gets the engine's verdict beneath, tightened by the chat guard.
- **Correlating a proxied call** cannot use ids. fleetd holds every pending proxied request it asked the mod to run; the gate confirms the engine's call matches one of them by tool and input over the socket (a local round trip, measured at tens of milliseconds) and gets that task's policy back. A call that matches nothing pending is denied.
- **Correlating a worker's call** uses `agentId`: the mod records `agentId → task` in fleetd at spawn, and the gate asks fleetd for that task's agent-type policy.
- **Policy per agent type**, evaluated in the gate's `tool.check`: `allow` for file tools whose resolved real path is inside the task's worktree and for Bash matching the type's command-prefix allowlist; `deny` for out-of-policy; `needs-human` for the grey zone. The `Agent` tool is allowed from fleet only for `fleet:*` types; `SendMessage` is allowed from fleet only when fleetd listed the address.
- **Grey zone, local worker**: the gate returns `deny` with reason `pending approval <ask>`. The mod's `$.tool.call` resolves `{ deny }`, fleetd parks the task in `needs-approval`, and on approval replays the same request, which the gate now allows. The worker's transcript never sees the deny. Denial on answer or timeout becomes a normal tool error.
- **Grey zone, Claude worker**: the engine's loop cannot be paused; a gate deny reaches the model as a tool error (verified). The worker runs `permissionMode: dontAsk` so nothing can reach a dialog in a detached hub. For what policy marks needs-human, the deny reason tells the worker to end its turn with `awaiting-approval`; the hub sees `turn.complete`, the task parks, and approval resumes the worker by message (`$.session.send({ to: { agentId } })`).
- Claude workers get `AskUserQuestion` and `ExitPlanMode` in `disallowedTools`, since a headless hub cannot answer them. `fleet_ask` replaces them and goes through `needs-input`.
- **Bash scoping**: the Bash tool has no `cwd` input and every call starts in the session's cwd (the hub's), so the mod prefixes `cd <worktree> &&` for project-scoped types. Policy checks the worker's original command: `cd` is denied, and any absolute path in the command must resolve inside the worktree. A global `diagnostics` prefix set (`rocm-smi`, `nvidia-smi`, `df`, `free`, `ps`, `uptime`) is available to types that declare it, outside project scope. The mod's own `allow` means the engine's compound-command prompt never fires.
- Read-only types (judges) get Read, Grep, Glob with path checks and Bash limited to `git log|diff|show|status` and the diagnostics set if declared.
- MCP: servers listed in the mod's manifest, connected with `$.mcp.connect` on demand; per type an allowlist of `server:tool`.
- Skills: `AgentSpec.skills` for Claude workers; for local workers fleetd injects the skill markdown into the system prompt from the config skills dir.
- Who answers an ask: an attached chat session (pane or `/fleet answer`), phase 2 a messaging-platform bot restricted to the owner's user id, or a timeout policy that denies and escalates.
- **SendMessage guard.** The built-in SendMessage tool stays available because the engine's own subagent plumbing uses it, so misuse is caught at the event instead: a `session.send` hook in both roles refuses a model-originated send (`e.origin.kind: 'model'`) from a fleet loop unless `to` is an address fleetd lists for that task, and refuses every model-originated send from the chat session, answering `{ isDelivered: false, reason }`. Plugin-originated sends (the mod's own transport) pass.
- **Hiding fleet types.** `agent.offer` answers `{ isOffered: false }` for every `fleet:*` type in both roles, so no model can spawn a fleet agent through the Agent tool; only the hub mod's `$.agent.spawn` does.

### Minimal context for local workers

Local models are smaller and slower, so a worker starts with the least context that lets it do the task:

- fleetd builds the system prompt from scratch: role, the task spec and acceptance, the worktree path, the handoff note if any, and the skill text the type declares. No engine prompt, no CLAUDE.md, no environment block.
- Tool schemas are the type's few tools only, with descriptions rewritten short for the model; the engine's built-in descriptions are long and Claude-tuned and are never forwarded verbatim.
- No preloaded transcript; the first user turn is the task.
- Reasoning effort per model from `quirks` (A3B only accepts `high`).

Claude workers in the hub get the equivalent: `AgentSpec.prompt` replaces the system prompt whole, `omitClaudeMd: true`, a short `tools` list, and the hub session launched with `--exclude-dynamic-system-prompt-sections`, `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1`, `CLAUDE_CODE_DISABLE_BUNDLED_SKILLS=1`, `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, and `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` sized to the fleet. The exact variable that drops the Claude Code marker was not identified by name in this build's binary (`CLAUDE_CODE_ATTRIBUTION_HEADER` and `CLAUDE_CODE_SIMPLE` are the nearest candidates); confirm in the spike by reading the hub's `prompt.compose` sections.

## 7. Context management

- **Workers** are one attempt. At a configurable fraction of the model's context the worker writes a handoff note and stops; the next attempt opens with it. Local workers carry a task-local transcript only.
- **Router** has no transcript to compact: every decision is one call whose input is assembled from the task store to a fixed budget (`router.input_tokens`, default 8k). What goes in, in order of priority: the task record, its parent chain as one-line summaries, sibling states, the latest handoff or report, the fleet-wide summary (counts per state, endpoint state), and only then any excerpt. Anything larger than its share of the budget (a long review history, a big merge report) reaches the router as a summary produced by a summarisation task on Flash-Next or Haiku, with a pointer to the full artifact. When a decision needs tools (reading a report, listing a worktree), the router runs as a short `$.agent.spawn` with the router tools; that run is one-shot, its transcript is discarded, and its conclusion is written back into the task record so the next call starts from the record, never from the run.
- **Judge** carries nothing between calls either. A judge call gets diff, tests, spec and review history, compacted to a size budget by Flash-Next summarisation when needed.
- **Chat** gets one batched digest turn via `$.prompt.submit` per wake. The router composes digests (Haiku, short). Full artifacts stay in the store; `fleet_result` pulls detail.
- **Chat compaction** is the one long-lived context. The chat mod hooks `session.compact` and adds instructions to keep open task ids, pending asks and the project list, and re-injects a fresh fleet summary from fleetd after the compaction so nothing about the fleet depends on the summary's accuracy.
- **Claude worker handoffs** are built from `$.session.messages({ agentId })` by the hub mod at `turn.complete`, so a worker that stopped without writing one still leaves a usable note.
- **Hub** main context never grows: no prompts are sent to it.

## 8. Storage

- SQLite in fleetd (`node:sqlite`): tasks, attempts, tool-call log, asks, artifacts index, endpoint observations, agent-type registry snapshot.
- Worktrees under `~/.cache/fleet/worktrees/<repo-id>/<task>` (outside the main tree so git never sees them as untracked); artifacts and reports under `~/.cache/fleet/tasks/<task>/`.
- Config in `~/.config/fleet/` (§12); secrets in the mod's `userConfig` sensitive fields. Endpoint keys for remote endpoints reach fleetd from the hub mod's `options` at `attach`, held in memory only, never written by fleetd. The local endpoint needs none.
- `$.store` holds only mod-local settings and the socket path. `$.state` holds pane state.

## 9. UI (client role only)

- `AbovePrompt` band: `fleet: 3 running · 2 queued · 1 ask · llama-router: Flash-Next busy`.
- `/fleet` pane: task tree for the current project with state, agent type, model, attempt, age; global summary header; hotkeys for detail, answer, approve/deny, cancel, retry.
- Task detail pane: spec, state history, last tool calls, handoff, artifacts.
- Toasts for escalations and new asks. `$.ui.status` for fleetd connection state.
- Commands: `/fleet`, `/fleet status`, `/fleet answer <id> <text>`, `/fleet approve|deny <ask>`, `/fleet cancel <id>`, `/fleet endpoints`.

## 10. Mod tools

Chat and router: `fleet_assign`, `fleet_status`, `fleet_result`, `fleet_answer`, `fleet_approve`, `fleet_cancel`.
Workers (via proxy): `fleet_escalate`, `fleet_request_review`, `fleet_ask`, `fleet_handoff`.

Chat-session allowlist: `fleet_*`, Read, Grep, Glob, WebSearch, WebFetch. Everything else, SendMessage and ListAgents included, is denied with a reason that says to assign it. Denied tools cannot be hidden, so a `tool.describe` hook rewrites their descriptions to say they are delegated here, and a `prompt.compose` hook appends an orchestrator section to the chat's system prompt: what the fleet is, how to assign, that it must not do the work itself.

## 11. Mod ⇄ fleetd protocol

Three channels, each used for what it is good at.

1. **Requests, mod → fleetd**: JSON over the Unix socket with `$.http.fetch({ socketPath })`. Every call is short (well under the 30 s fetch limit).
   - client: `attach`, `create_task`, `cancel`, `answer`, `approve`, `status`, `result`.
   - hub: `attach { role: hub }`, `tool_result`, `anthropic_result`, `heartbeat`, `merge_report`.
2. **Push, fleetd → hub**: the hub mod spawns a small tail client (`$.process.spawn(["node", "fleet-tail.js"])`) from `session.start` and reads events off its stdout for the session's life: `tool_call`, `anthropic_call`, `resume`, `run_merge`. The engine's own example shows a child kept for the session's life this way. The tail dies on a hot reload and is respawned; fleetd re-sends anything unacknowledged. A `$.clock.every` poll of `poll_work` is the fallback when the tail is down.
3. **Session to session**: `$.session.send({ to: { sessionId } })` between chat and hub, received by a `session.receive` hook (verified, SPIKE.md §4). The text arrives wrapped in `<cross-session-message from="uds:..." from-name="..." from-mode="...">`, so the receiving hook strips the envelope before matching. Hub → chat carries the wake digest, which the chat mod's hook either lets through as the turn or consumes and re-posts batched with `$.prompt.submit`. Chat → hub is only a nudge (`poll now`); the hub mod consumes it with `{ consumed }`, because an unconsumed delivery starts a turn of the hub's model. The sender's `plugin` claim is not authenticated, so nothing is keyed on it; fleetd stays the source of truth. The send is a `SendMessage` tool call underneath, allowed by the gate for fleet origin only.

**Messaging is mod-provided throughout.** No model in the fleet uses the built-in SendMessage or ListAgents for fleet traffic: the chat allowlist denies both, workers get `fleet_*` tools, and every message is a fleetd record. The mod uses `$.session.send` only as a transport, always by id (`{ sessionId }` or `{ agentId }`) from fleetd's records, never by display name, so a renamed, cleared or restarted session cannot misroute. A send to a session that is gone fails at the mod, and fleetd keeps the message queued for the next attach.

## 11a. How things get launched

| What | Launched by | Mechanism | Lifetime |
|---|---|---|---|
| fleetd | systemd user unit (`fleetd.service`), or the client mod on `session.start` when the socket is dead: `$.process.run(["setsid", "node", "fleetd.js", "--daemon"])`, the child detaching and the parent exiting at once | detached daemon | until stopped |
| hub session | fleetd, from a trusted directory, via `claude --bg -n fleet-hub --plugin-dir <mod> --plugin-dir <mod-gate> --model haiku --permission-mode default --settings <role=hub>`; fleetd reads the new id from `claude agents --json` by name and stores it; health from the hub's socket heartbeat | Claude Code's own background-session manager, not a child of fleetd | fleetd re-launches with a bare `claude --bg --resume <full uuid>` (saved flags restored) when the heartbeat stops; in-flight Claude workers die with it and their attempts are failed with a handoff from the tool-call log |
| router / judge call | hub mod, from a `$.clock.every` poll that found `anthropic_call` work | `$.model.complete` (tool-less) or `$.agent.spawn` of a `fleet:*` type with `background: true` | one call or one subagent run |
| Claude worker | hub mod, same poll | `$.agent.spawn({ subagentType: "fleet:<type>", prompt, name, cwd: worktree })`; spawn resolves at once because the type is `background`; result arrives on `turn.complete` by `agentId`; a parked worker is resumed by `$.session.send({ to: { agentId } })` | one task attempt |
| local worker | fleetd | an in-process async loop against the endpoint; tools proxied to the hub via `poll_work` | one task attempt |
| merge script | hub mod | `$.process.spawn`, output to a report file | one run |

A plugin cannot start a teammate (`isTeammate` is pinned to the Agent tool's own call), which is one more reason the hub is a session of its own rather than an agent inside one.

## 12. Config (`~/.config/fleet/`)

- `endpoints.json`: `{ name, base_url, api: openai | anthropic | ollama, key_ref?, discovery: static | dynamic, models: [{ id, slots, ctx_budget_fraction, speed_class, quality_class, roles[], quirks{} }] }`. Discovery fills context length, max output, reasoning levels, tool support; config adds the rest. Later-phase fields, reserved now: `budget { usd_per_day?, tokens_per_day? }`, `access: key | oauth | free`, `refresh_s` for a dynamic model list, `rate { rpm?, tpm? }`.
- `agents/<type>.json`: `{ name, model: endpoint/id, system_prompt_file, tools[], bash_prefixes[], diagnostics?: true, mcp: ["server:tool"], skills[], effort, budget, scope: project | global }`.
- `skills/<name>.md` for local workers.
- `loops.json`: detection thresholds. `merge.json`: per-repo test command and integration branch.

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
    hooks/hooks.json, hooks/register.tsx, hooks/*.ts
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

- The mod is developed from the repo with `--plugin-dir mod/` on both the hub and a chat session, so edits hot-reload in both. Validate with `claude plugin validate mod/` and type-check with `tsc -p mod/` once the engine has laid its types beside it.
- Mod behaviour is tested with `claude plugin test`: the allowlist guard, the `tool.check` policy, deny-and-replay, `session.send` and `session.receive` handling, the pane under `terminal` and `desktop`.
- fleetd is tested with Node's test runner against an in-memory SQLite and a fake endpoint that mimics `/v1/models`, `/props`, `/status` and streaming chat completions, including swap latency.
- End to end: the §14 spike, then one real feature through the full phase pipeline on a scratch repo.

## 12b. Later phases

- A cloud messaging platform client (Discord, Telegram or another) for digests, answers and approvals, owner-only.
- More endpoints: budgeted paid APIs, endpoints with a dynamic free-model list and changing access, Ollama-API hosts. The scheduler gains budget and rate limits as inputs; the endpoint record already reserves the fields.
- More than one model resident on the local endpoint; `slots` per model and the swap-on-idle rule generalise to a per-endpoint capacity set.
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

None.

## 16. Implementation order

Each step ends with something runnable and tested before the next starts.

1. **fleetd core**: config loading (`endpoints.json`, `agents/*.json`, `loops.json`, `merge.json`), endpoint discovery and monitors, SQLite schema (tasks, attempts, deps, tool calls, asks, events, observations), task DAG and state machine, socket API, tail client. Fake-endpoint tests.
2. **fleetd local loop**: streaming OpenAI-compatible loop with per-type system prompt and trimmed tool schemas, proxied tool calls, loop detection, handoff on budget, scheduler with swap-on-idle and per-model observations.
3. **mod, hub role**: attach and heartbeat, tail reader with poll fallback, proxied-call executor, Anthropic executor (router calls, judge spawns, Claude worker spawns, resume by message), `agentId → task` registration, merge script runner, `session.receive` consumer.
4. **mod-gate**: policy from fleetd (pending-call match, `agentId` lookup), `Agent` and `SendMessage` rules, `.catch` fail-closed, `claude plugin test` coverage.
5. **mod, client role**: allowlist guard, `prompt.compose` and `tool.describe`, `fleet_*` tools, re-attach on `/clear`, `session.compact` hook, digest handling.
6. **UI**: band, `/fleet` pane and task detail, commands, toasts.
7. **Launchers**: fleetd systemd unit and in-mod fallback, hub launch and resume from fleetd, `config.example/`.
8. **End to end**: one real feature through the phase pipeline on a scratch repo, then the first real task.
