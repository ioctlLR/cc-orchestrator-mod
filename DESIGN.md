# Fleet orchestrator mod — design

Living document. Design settled 2026-10-09; spike done the same day (SPIKE.md); first and second design reviews folded in 2026-10-09.

## 1. Goal and principles

A Claude Code mod that turns an interactive session into a delegating orchestrator over a fleet of agents, some on Anthropic models, some on local models behind an OpenAI-compatible endpoint.

- The chat session discusses and assigns. It does not do the work. A tool allowlist on the chat session enforces this.
- Every agent gets only the tools, MCP servers and skills its type declares. The hub's main loop has no role, so it gets no tools.
- Approvals are human-only. No model, chat or router, can answer a permission ask.
- Only the chat session is long-lived from the user's point of view. Workers are one task attempt each. Router and judge are stateless over the task store. The hub is long-lived but its own model loop never runs.
- One permission path and one audit trail: every worker tool call that touches the machine, local or Anthropic, goes through the engine and the gate. The `fleet_*` tools only write fleetd records (§10).
- Workers never move a git ref. fleetd commits at the pipeline's judge gates (§4), and only a land the user approved touches the user's branch.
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
   connects/disconnects             │ merge and land runner    │            │  no UI                  │
                                    │ gate commits, snapshots  │            │ fleet-gate plugin:      │
                                    │ sandbox wrapper (bwrap)  │            │  tool.check policy      │
                                    └───────────┬──────────────┘            └─────────────────────────┘
                                                │ OpenAI-compatible HTTP
                                                ▼
                                   localhost:11434/v1 (llama-router) + future endpoints
 phase 2: a cloud messaging platform bot (Discord, Telegram or another) = another fleetd client (digests out, answers and approvals in, owner-only)
```

- **fleetd** is global: one per user, daemonized, outlives mod reloads and sessions. It owns the SQLite store, the scheduler, the local model loops, the pending-asks queue, the hub's lifecycle, every git write (gate commits, attempt snapshots, merge, land) and the Bash sandbox wrapper.
- **hub** is a Claude Code background session, launched by fleetd from a trusted directory with the one launch line in §11a, whose only job is to host the mod in `hub` role, because the session credential never leaves the engine. Its main loop is never prompted; all Anthropic work runs from `session.start` via `$.agent.spawn` and `$.model.complete`. Verified (SPIKE.md §1): it starts idle with no prompt, `session.start` fires at once, timers and a spawned child keep running, `$.agent.spawn` works from a timer. It survives chat sessions and fleetd restarts, is listed by `claude agents --json`, and can be opened with `claude attach <id>`. Resume, restart and upgrade are in §11a. `--plugin-dir` folders are watched, so the mod hot-reloads there. A reload kills the tail and any in-flight call, so the production hub loads a pinned release copy (`~/.local/share/fleet/<version>/mod` and `.../mod-gate`), and only a dev hub (`fleet-hub-dev`, against its own fleetd socket) loads the repo folders. `--model haiku` only makes an accidental main-loop turn cheap; every agent type names its own model. The main loop has no tools and every delivery addressed to it is consumed (§6, Hub main loop), so an accidental turn can do nothing. The hub is isolated from the user's own setup: no user, project or local settings, no installed plugins, no MCP servers beyond the mod's own (§11a). The spike hub ran the hooks of the user's installed plugins, which this rules out.
- **fleet-gate** is a second, tiny plugin loaded beside the mod. The engine skips a plugin's own hooks on everything its own code raised, including every call in the loop of a worker it spawned, but another plugin's hooks run on those calls with `next.origin.plugin` naming the mod. So the mod acts and the gate judges: the gate's `tool.check` is the one permission policy for proxied calls and for fleet-spawned Claude workers. It has its own `userConfig.socket` and its own request group to fleetd (§11).
- **chat sessions** are thin clients. Several may attach; none is special. A chat mod attaches with its `$.session.id()` and cwd, and re-attaches whenever that id changes (`/clear` and `/new` fire `session.end` with `reason: 'clear'` and no `session.start` after it, so the mod re-reads the id on the next `turn.start`). fleetd maps the cwd to a project (its repo root, or none). A chat can create and see tasks in any project (chat scope is global). Wakes are pulled, not pushed: the chat mod polls fleetd (§11). A project's digests go to the newest live chat attached in that project, else to the newest live chat anywhere, and are held while no chat is live. An attachment is live while it polls; one that misses `policy.json`'s number of poll intervals expires, and `session.end` detaches cleanly.
- **Why two processes.** The hub holds what only the engine has: the Anthropic credential, the built-in tools, the permission path and the subagent loop. fleetd holds what the mod sandbox cannot do: listen on a socket (nothing in `$` accepts a connection), stream HTTP (`$.http.fetch` is whole-body with a 30 s cap, shorter than one local-model turn), keep real storage (`$.store` 4 MiB, `$.fs` 4 MiB per file, no append), and keep a loop or a git operation running through a mod reload or a hub respawn. Scheduling lives in fleetd because it is coupled to the local loops and must keep running while the hub restarts. Routing and judgement live in the hub because they are model calls.
- One mod codebase, role from `userConfig`: `client` or `hub`.
- **Work isolation**: one git worktree per pipeline root (one tests ⇄ judge-tests → implement → review ⇄ fix → judge-phase sequence, §4), shared by its tasks in turn, on a branch created from the repo's integration branch so a pipeline sees earlier merged work; the DAG keeps writers in a chain from overlapping. Workers cannot commit: their sandbox mounts the git dir read-only (§6). Merge runs in a per-repo integration worktree. Landing in the user's checkout is a separate, human-approved step (§4 Land).

## 3. Roles and models

| Role | Model | Lifetime | Scope | Runs where |
|---|---|---|---|---|
| chat | user-set (default Sonnet 5.5) | the session | global | chat session main loop |
| router | Haiku | stateless, per decision | global | hub, `$.model.complete`; short `$.agent.spawn` when it needs tools |
| project judge | Opus | stateless, per judgement | project | hub, `$.agent.spawn` |
| general judge | Opus | stateless, per judgement | global | hub, `$.agent.spawn` |
| escalation | Fable | per escalation | project | hub, `$.agent.spawn` |
| merge, land | none: a fleetd script | per merge, per land | one per repo | fleetd child process; outcome in the task store |
| local workers | per agent type | one task attempt | project | fleetd loop, tools proxied via hub |
| Claude workers | per agent type | one task attempt | project | hub subagent, `cwd: <worktree>`, `permissionMode: dontAsk` |

An attempt is one worker's run of one task; a task gets up to `max_attempts` of them.

Agent type sets the model. The task may carry `judge: project | general`, which fixes the judge instead of letting the router choose one; the task is still routed.

The router routes, and answers only what it has authority over: facts in the task store (who got or will get what, a task's state, what is recorded for it). It makes no judgement calls. Tools for every role are in §10. Project judge: read-only tools scoped to the project. General judge: read-only tools, unscoped. Workers: per type (§6).

## 4. Task model

### Record

```
task {
  id, project, parent?, deps[]            -- DAG; deps must reach `done`
  kind: spec | tests | judge-tests | implement | review | fix | judge-phase | merge | land | custom
  agent_type, model, judge?: project | general
  state, attempt, max_attempts
  worktree, branch                        -- the pipeline root's
  spec, acceptance
  budget { tokens, active_ms, review_rounds }
  escalate_to: router | judge | fable | chat
  created_by: chat | router | judge | task:<id>
  artifacts[], handoff
  timestamps
}
```

### States

`queued → ready → assigned → running → {done | failed | blocked | needs-input | needs-approval | escalated | cancelled}`

- `ready` when all deps are `done`; `blocked` when a dep failed and the router has not yet decided.
- `needs-input`: the worker asked a question (`fleet_ask`) and waits for the answer, which climbs the ladder (§6, Who answers). Wakes chat only when the question reaches the user.
- `needs-approval`: a tool call or a land awaiting a human answer (§6, §4 Land). Shown in the pane, not a chat wake unless aged past `policy.json`'s threshold.
- `escalated` carries the trigger; the router routes it up the ladder.

### Phase pipeline (default for a feature)

```
spec (chat, with the user) → tests (local) ⇄ judge-tests (Opus) → commit
   → implement (local) → review (local) ⇄ fix (local), bounded by review_rounds
   → judge-phase (Opus) → commit → merge (fleetd, §Merge) → land (fleetd, on the user's approval, §Land)
```

The spec and acceptance are drafted by the chat with the user and arrive with `fleet_assign`; the router only creates the pipeline's nodes from them.

The two judges are the gates, and each ends with `fleet_verdict` (§10):

- **judge-tests** accepts, and fleetd commits the tests to the pipeline branch; or sends them back with notes as a new tests attempt, bounded by `review_rounds`; or escalates.
- **judge-phase** runs once review ⇄ fix has converged (the reviewer accepts). It accepts, and fleetd commits the work and queues the merge; or tasks a fix with notes, which restarts the review ⇄ fix cycle; or escalates.

An implement task may call `fleet_request_review`; the router appends review and fix nodes with deps. Every node of one pipeline works in the root's worktree on the root's branch, in DAG order.

A spec flaw or a nontrivial architecture call, raised by a worker (`fleet_escalate`), a reviewer or a judge, goes to a spec-revision task (kind `spec`) run by the project judge, then Fable if the judge cannot settle it, then the user. A revised spec restarts the pipeline from tests on the same worktree and branch; committed tests are revised, not discarded.

### Commits and snapshots

Workers never commit. fleetd commits at the two gates, with a message built from the task record (pipeline, phase, task ids, the judge's notes). It always passes an explicit `GIT_DIR` and `GIT_WORK_TREE` from its own records, never relying on the worktree's `.git` file, which a worker could have rewritten.

Every attempt's end (done, failed, handoff, parked) is also snapshotted, off the branch: fleetd adds the tree to a temporary index (`GIT_INDEX_FILE`, `git add -A`, which respects `.gitignore`), runs `git write-tree`, and `git commit-tree` onto the branch head, stored as `refs/fleet/<task>/<attempt>`. Snapshots are a failed attempt's rollback point and the diff between attempts that the router and judges are shown; the same write-tree is the loop detector's file-tree hash. They are deleted when the pipeline is merged or cancelled. A retry starts from the failed attempt's tree with its handoff, unless a judge rolls back to a snapshot or the last gate commit (choosing a rollback is a judgement call, so not the router's).

### Merge

No agent and no hub. fleetd runs the merge script as its own child, since it outlives hub restarts and owns the integration worktree's state, with output to a report file under the task. The integration worktree (`worktrees/<repo-id>/_integration`) is fleet-owned and touched only by merges, one at a time. Worktrees share the repo's refs and objects, so nothing is fetched.

- The integration branch is created from the land target branch (`merge.json`) on first use. Pipeline branches are created from integration.
- Every run starts with recovery: if `MERGE_HEAD` exists, `git merge --abort`; if the tree is dirty, `git reset --hard` to the integration head.
- It then merges the target into integration (`git merge --no-edit <target>`), so integration always contains the user's latest work and Land stays a fast-forward.
- Then `git merge --no-commit` of the pipeline branch, the repo's test command from `merge.json` inside the sandbox (§6), commit if clean, abort otherwise.

A successful merge needs no model call: fleetd marks the task done and queues the land. A failure (a conflict in either merge, or failing tests) goes to the router with `{ status, report_path }`; the router reads the report, through a summarisation task when it is large, and escalates to the project judge, which decides: a fix task, a rebase task, or chat.

### Land

Integrated work reaches the user's checkout only on the user's approval. After a successful merge the land task waits in `needs-approval`, answered from the pane or `/fleet land <repo>`, which can also be run at any time. fleetd first checks that integration contains the target (`git merge-base --is-ancestor <target> <integration>`); if not, it runs a merge-only pass (recovery, target into integration, tests) and asks again. It then runs the script in land mode, `git -C <repo> merge --ff-only <integration>`, only when the checkout is on the target branch from `merge.json` and `git status --porcelain` is empty. Otherwise it changes nothing and tells the user the branch is ready. It never touches a dirty tree, never makes a non-fast-forward merge in the checkout and never switches its branch. It runs in the checkout because git will not move a branch that is checked out in another worktree.

### Escalation

Ladder: local reviewer → router → judge → Fable → chat. Chat is woken when an escalation or a question reaches the user, on a top-level completion, on an approval (tool call or land) aged past `policy.json`'s threshold, and at the Anthropic hard cap (§5).

Defaults: 3 review/fix rounds, 2 attempts per task, 45 min of active time per local task. Active time is the time the endpoint spends serving the task's requests plus the task's own tool runs; queueing for a slot, swaps, and parking in `needs-approval` or `needs-input` do not count. Serving time comes from the endpoint, not from fleetd's request latency, which includes queueing inside llama-router: llama.cpp's `timings` (`prompt_ms` + `predicted_ms`) on the final chunk, passed through by llama-router or kept by it per `X-Conversation-Id` (§15). When timings are absent, fleetd uses wall time minus the queueing it observes on `/status`.

Triggers: rounds exhausted; tests still failing after attempts; worker self-reports; out-of-policy need; context budget hit without a clean handoff; active-time limit; loop detection (below).

### Loop detection

Local workers (fleetd watches the loop's stream):

- A call sequence (names + normalised inputs) of length 1 to k repeated r times in a row while the worktree's file-tree hash stays unchanged. fleetd recomputes the hash after every call that can change files, with `git write-tree` over a temporary index (incremental, respects `.gitignore`). This covers a single repeated call, an Edit/Write that changes nothing, and a test loop that fails the same way with no fix in between; re-running tests after a real edit is not a loop.
- Same tool error N times in a row.
- Thinking or output run past 16k tokens with n-gram repetition above a threshold.
- No new artifact or diff over X minutes of active time (backstop).

On trigger: cut the stream, record the handoff, mark the attempt failed with the trigger, let the scheduler decide retry or escalate. The front-end's own `/status.reasoning_recoveries` counter is logged alongside.

Claude workers: only the error streak, counted per `agentId` from the gate's `record_call` stream with gate denies included. Anthropic models rarely repeat themselves, but they do retry a denied or failing command in variants. On trigger the gate denies every further call from that `agentId` with a reason telling it to stop, and the attempt fails with the trigger on `turn.complete`. Otherwise they rely on `maxTurns`, the token budget and the engine's own compaction.

Thresholds: sequences up to k = 4 calls repeated r = 3 times (starting values, to tune), error streak 4, 10 min of active time with no new diff or artifact; all of them and the n-gram window live in `loops.json`.

## 5. Scheduler

Endpoints are the unit of capacity. Each endpoint has models, a per-model `slots` from config (discovery does not publish it), and a live monitor.

- **llama-router** (`localhost:11434`): a semi-custom front-end over llama.cpp, not Ollama and not llama-swap. One model loaded, one slot. Live state from `/props` (loaded model, `total_slots`, `n_ctx`), `/status` (`busy`, `queued`, `phase`, `reasoning_recoveries`), `/slots`. `/api/version`, `/api/tags` and `/api/show` work; `/api/chat`, `/api/generate` and `/api/ps` do not. Swapping and queuing are the endpoint's; a load/unload endpoint exists but fleetd never calls it. llama-router also owns KV-cache handling across swaps, keyed on the conversation id below; save and restore across swaps is designed on the router side (§15).
- **Conversation id**: every agent session fleetd runs against a non-Anthropic endpoint, local or a cloud API, gets its own unique opaque id, sent as `X-Conversation-Id` on each request so the endpoint can correlate and timestamp that conversation's requests. A session that takes over from a failed one is a new session with a new id. Anthropic agents run in the hub on the engine's own client, which has its own logic for this.
- **Swap on idle, with a short grace**: fleetd holds back work for model B only for a short grace period while model A's running tasks are between requests (a tool run, a proxied call), never until A fully drains, so agents waiting on B do not sit idle for long. The model with the most ready work (then priority) goes next; phases still tend to batch by model.
- **Per-model limits** from config: `max_parallel` active tasks and `max_total` assigned tasks, parked ones included. Tasks interleave freely on a slot while their contexts are under `interleave_max_tokens`; above it a task keeps the slot for consecutive turns until it blocks on something long (a tool run, an approval), because interleaving large contexts on one slot re-prefills them every turn.
- Ready tasks grouped by model; within a model, priority then age.
- **Anthropic** is an endpoint too (`api: claude-code`: the hub's engine, which fleetd never calls), limited by spend rather than slots. The hub reports token usage per call (`$.model.complete` results, `turn.complete`) to fleetd, which records it per model and per window. Config sets a rate and caps per window in weighted tokens (per-model weights; a subscription credential's limits are rate windows, not dollars). Levers as usage nears a cap, in order:
  1. Pacing: a delay of about a second before each send and after each response, scaled up with usage. The hub mod sleeps around `$.model.complete` and spawns; for a Claude worker's own turns, the gate sleeps before answering the worker's `tool.check`, which delays its next request. `pacing.max_ms` is capped at 5 s so that pacing, the registration wait (2 s, §6) and the fleetd round trip stay well inside the 10 s hook budget.
  2. Slower starts: new Anthropic tasks start at a reduced rate.
  3. Steering: the router prefers an agent type's `local_equivalent` for new starts.
  4. Hard cap: new Anthropic starts queue, in-flight work finishes, and the chat is told.
- fleetd records observed load time and throughput per model as scheduler tie-breakers.

## 6. Tool proxy and permissions

Local workers never touch tools. The loop in fleetd emits a tool call; the hub mod runs it with `$.tool.call` or `$.mcp.call` and returns the result. The `fleet_*` worker tools are not proxied (§10).

Constraints that shape this: `$.http.fetch` times out at 30 s and a hook has a 10 s budget. Nothing in the mod blocks on a human. Facts verified in the spike (SPIKE.md §2): a plugin's own hooks never see its own calls or its spawned workers' loops, so the gate plugin judges them; the engine replaces any `tool_use_id` the mod passes with `toolu_plugin_<hex>`; a hook `allow` overrides an engine `ask`, so no dialog ever opens for an approved call and no `--add-dir` is needed; a hook `deny` overrides a settings allow rule; `$.agent.spawn` and `$.session.send` are `Agent` and `SendMessage` tool calls underneath and pass through the same gate. Whether `$.mcp.call` does too is open (§15).

- **Who the gate is judging.** `next.origin.plugin === 'fleet'` marks a fleet-originated call. With `agentId` absent it is a proxied call the mod made for a local worker; with `agentId` set it is a fleet-spawned Claude worker's own call. A call with `agentId` set and any other origin comes from a worker the hub's main loop spawned through the Agent tool (SPIKE.md §1, test 5); nothing legitimate does that, so the gate denies it. Any other call is the chat's model and gets the engine's verdict beneath, tightened by the chat guard; the hub's main loop has no tools (Hub main loop, below).
- **Correlating a proxied call** cannot use ids. fleetd holds every pending proxied request it asked the mod to run, and never has two with the same tool and normalised input in flight at once: a duplicate (two workers reading the same file at the same moment) waits for the first to finish. The gate sends the engine's call to fleetd (`match_proxied_call`, a local round trip measured at tens of milliseconds), which matches it to exactly one request by tool and input and returns that task's policy; a call that matches nothing is denied. A matched request is consumed, so it cannot approve a second call. For Bash the match is on the wrapped command (Bash sandbox, below).
- **Dispatch is claimed.** Events reach the hub over the tail and, while the tail is down, the `poll_work` fallback, so one event can arrive twice. Before running one, the mod sends `claim { event_id }`; fleetd answers ok exactly once per event, and the mod drops the event otherwise. A delivered but unclaimed event is re-sent after a reconnect; a claimed one never is. A claimed proxied call whose result never arrives (hot reload, hub respawn) becomes a tool error for the worker saying the call was interrupted and its effect is unknown. The same holds for `anthropic_call` and `resume`.
- **Correlating a worker's call** uses `agentId`. Before spawning, the mod registers the pending spawn with fleetd (`register_spawn`); the gate's allow of the matching `Agent` call marks it allowed and awaiting an id; `$.agent.spawn` resolves with the `agentId`, and the mod registers `agentId → task` (`register_agent`). The worker's loop starts at once, so its first call can reach the gate before that registration: fleetd holds a lookup for an unknown `agentId` for up to 2 s while any spawn is awaiting its id, and answers no-task (deny) at once when none is.
- **Policy per agent type**, evaluated in the gate's `tool.check`: `allow` for file tools whose resolved real path is inside the task's worktree and for Bash matching the type's command-prefix allowlist; `deny` for out-of-policy, including file-tool writes to `<worktree>/.git`; `needs-human` for the grey zone. `Agent` and `SendMessage` are allowed only for the mod's own calls (`agentId` absent) that match a pending spawn or send in fleetd, and `Agent` only for `fleet:*` types; a worker loop (`agentId` set) gets neither. The gate reports every Claude-worker call and its verdict to fleetd (`record_call`) for the audit trail and the error streak (§4).
- **Grey zone, local worker**: the gate creates the ask (`create_ask`) and returns `deny` with reason `pending approval <ask>`. The mod's `$.tool.call` resolves `{ deny }`, fleetd parks the task in `needs-approval`, and on approval replays the same request, which the gate now allows. The worker's transcript never sees the deny. Denial on answer or timeout becomes a normal tool error.
- **Grey zone, Claude worker**: the engine's loop cannot be paused; a gate deny reaches the model as a tool error (verified). The worker runs `permissionMode: dontAsk` so nothing can reach a dialog in a detached hub. For what policy marks needs-human, the gate creates the ask and the deny reason tells the worker to end its turn with `awaiting-approval`; the hub sees `turn.complete`, the task parks, and approval resumes the worker by message (`$.session.send({ to: { agentId } })`). On approval fleetd records `{ agentId, tool, normalised input, expires }` and the gate allows one matching call; the resume message quotes the approved call and tells the worker to retry it verbatim. A retry that does not match goes through policy again and may raise a second ask.
- **Approval scope.** Whoever approves picks the scope: once (that call), task (the command prefix, for the rest of the task) or type (the prefix joins the agent type's allowlist as a grant in fleetd's store, for every task of that type until revoked with `/fleet revoke`). Without it a worker that runs the same grey-zone command repeatedly raises the same ask repeatedly.
- **Resume fallback.** If a finished background worker cannot be resumed by `agentId` (§15), fleetd starts a new attempt from its handoff with the approval or answer already recorded, not counted against `max_attempts`.
- Claude workers get `AskUserQuestion` and `ExitPlanMode` in `disallowedTools`, since a headless hub cannot answer them. `fleet_ask` replaces them. For a local worker it parks the task in `needs-input` and the answer becomes the tool's result. For a Claude worker, whose loop cannot pause, it records the question and returns text telling the worker to end its turn with `awaiting-input`; the task parks on `turn.complete`, and the answer resumes the worker by message, as in the grey zone.
- **Bash sandbox**: a command-prefix allowlist cannot confine a worker that can write files, since a test runner runs whatever the worker wrote, so every worker Bash command runs inside bubblewrap. Mounts: the worktree read-write; the repo's git dir read-only, so `status`, `diff`, `log` and `show` work and nothing can move a ref (verified, SPIKE.md §5); `$HOME` a tmpfs with only the toolchain dirs the type declares (`home_binds`, read-only unless marked writable) bound in, so credentials under `~/.claude`, `~/.ssh` and `~/.config` are out of reach; a private `/tmp`; the rest of the filesystem read-only; no network unless the type declares `network`. The wrapper also sets the cwd, since the Bash tool has no `cwd` input and every call starts in the hub's cwd. fleetd builds the wrapper, since it knows the worktree, the mounts and the type's `network` flag; its pending record keeps both the worker's original command, which the Bash policy checks, and the wrapped command, which the engine sees and the gate matches. The mod runs what it is given. For a Claude worker the gate's `tool.call` rewrites the model's command into the same wrapper; whether it may, and the order of that rewrite against `tool.check`, are open (§15). The merge script's test run uses the same wrapper over the integration worktree.
- **Bash policy**, on top of the sandbox, checks the worker's original command: the type's command-prefix allowlist; `cd` denied; `git config`, `git commit`, `git update-ref`, `git branch -f|-D`, `git push` and `git remote` denied with a reason (the read-only mount is the real control; the reason tells the worker that fleetd commits); any absolute or `..` path must resolve inside the worktree. A global `diagnostics` prefix set (`rocm-smi`, `nvidia-smi`, `df`, `free`, `ps`, `uptime`) is available to types that declare it, outside project scope. The gate's `allow` means the engine's compound-command prompt never fires.
- Read-only types (judges) get Read, Grep, Glob with path checks and Bash limited to `git log|diff|show|status` and the diagnostics set if declared.
- MCP: servers listed in the mod's manifest, connected with `$.mcp.connect` on demand; per type an allowlist of `server:tool`. If `$.mcp.call` turns out not to pass through `tool.check` (§15), fleetd enforces the allowlist before dispatch.
- Skills: `AgentSpec.skills` for Claude workers; for local workers fleetd injects the skill markdown into the system prompt from the config skills dir.
- **Who answers.** A permission ask (`needs-approval`) is answered only by a human: the pane or `/fleet approve|deny`, and in phase 2 a messaging-platform bot restricted to the owner's user id. A worker's question (`fleet_ask`) climbs router → judge → Fable → user. The router answers only facts it has authority over (what the task store records); anything needing judgement goes to the project judge, which answers it, marks it user-only and skips Fable, or passes it to Fable; Fable answers or passes it to the user. The user answers through an attached chat (the chat model's `fleet_answer`, the pane or `/fleet answer`). Timeouts for both kinds are in `policy.json`; on timeout a permission ask is denied and escalated, and a question escalates.
- **SendMessage guard.** The built-in SendMessage tool stays available because the engine's own subagent plumbing uses it, so misuse is caught at the event instead: a `session.send` hook in both roles refuses every model-originated send (`e.origin.kind: 'model'`) from the chat session or the hub's main loop, answering `{ isDelivered: false, reason }`. It cannot see a worker loop's sends, since the mod's own hooks are skipped there (SPIKE.md §2); the gate covers those by denying `SendMessage` and `Agent` to every call with `agentId` set. Plugin-originated sends (the mod's worker resumes) pass, and the gate still checks them against fleetd's pending sends.
- **Hiding fleet types.** `agent.offer` answers `{ isOffered: false }` for every `fleet:*` type in both roles, so no model can spawn a fleet agent through the Agent tool; only the hub mod's `$.agent.spawn` does. In the hub it only matters for the main loop; worker loops have no Agent tool.
- **Hub main loop.** It has no role and gets no tools. The hub is launched with `--tools ""` if that leaves intact the pool `$.tool.call` and worker `tools` lists draw from (§15); otherwise a hub-role `tool.call` guard denies every model-originated call without an `agentId`. The hub's `session.receive` consumes every delivery addressed to the main loop (`agentId` absent), since any local session can send to it. A delivery addressed to a worker passes only when fleetd holds a matching pending send (`register_send`), and is consumed otherwise.

### Minimal context for local workers

Local models are smaller and slower, so a worker starts with the least context that lets it do the task:

- fleetd builds the system prompt from scratch, stable parts first so tasks of one type share a cached prefix: role, the skill text the type declares, then the tool schemas. The task spec and acceptance, the worktree path and the handoff note if any go in the first user turn. No engine prompt, no CLAUDE.md, no environment block.
- Tool schemas are the type's few tools only, with descriptions rewritten short for the model; the engine's built-in descriptions are long and Claude-tuned and are never forwarded verbatim.
- No preloaded transcript.
- Reasoning effort per model from `quirks` (A3B only accepts `high`).

Claude workers in the hub get the equivalent: `AgentSpec.prompt` replaces the system prompt whole, `omitClaudeMd: true`, a short `tools` list, and the hub session launched with `--exclude-dynamic-system-prompt-sections` and the environment in §11a. Since workers' prompts are replaced whole and the main loop never runs, the variables that matter are `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` (sized to the fleet), `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` and the one that drops the Claude Code marker, still unidentified (§15). `CLAUDE_CODE_DISABLE_CLAUDE_MDS`, `CLAUDE_CODE_DISABLE_BUNDLED_SKILLS` and `CLAUDE_CODE_DISABLE_AUTO_MEMORY` are set for safety and not verified.

## 7. Context management

- **Workers** are one attempt. At a configurable fraction of the model's context a local worker writes a handoff note and stops; the next attempt opens with it. Local workers carry a task-local transcript only, persisted to SQLite turn by turn, so a parked task survives a fleetd restart. A Claude worker's context fraction is not observable; it relies on `maxTurns`, the token budget and engine compaction (§4).
- **Router** has no transcript to compact: every decision is one call whose input is assembled from the task store to a fixed budget (`router.input_tokens`, default 8k). What goes in, in order of priority: the task record, its parent chain as one-line summaries, sibling states, the latest handoff or report, the fleet-wide summary (counts per state, endpoint state), and only then any excerpt. Anything larger than its share of the budget (a long review history, a big merge report) reaches the router as a summary produced by a summarisation task on Flash-Next or Haiku, with a pointer to the full artifact. A tool-less decision returns the action list in §10. When a decision needs tools (reading a report, listing a worktree), the router runs as a short `$.agent.spawn` with the router tools (§10); that run is one-shot, its transcript is discarded, and its conclusion is written back into the task record so the next call starts from the record, never from the run.
- **Judge** carries nothing between calls either. A judge call gets diff, tests, spec and review history, compacted to a size budget by Flash-Next summarisation when needed, and ends with `fleet_verdict` or, for a question, `fleet_answer` or `fleet_escalate`.
- **Chat** gets one batched digest turn via `$.prompt.submit` per wake. The router composes digests (Haiku, short). Full artifacts stay in the store; `fleet_result` pulls detail.
- **Chat compaction** is the one long-lived context. The chat mod hooks `session.compact` and adds instructions to keep open task ids, pending asks and the project list, and re-injects a fresh fleet summary from fleetd after the compaction so nothing about the fleet depends on the summary's accuracy.
- **Claude worker handoffs** are built from `$.session.messages({ agentId })` by the hub mod at `turn.complete`, so a worker that stopped without writing one still leaves a usable note.
- **Hub** main context never grows: no prompts are sent to it and every delivery addressed to it is consumed.

## 8. Storage

- SQLite in fleetd (`node:sqlite`): tasks, attempts (with their snapshot refs), agent sessions (each with its opaque conversation id), local transcripts, tool-call log with claim state, asks, approval records and type grants, attachments, artifacts index, endpoint observations, Anthropic usage per model and window, agent-type registry snapshot.
- Worktrees under `~/.cache/fleet/worktrees/<repo-id>/<root-task>`, plus one `<repo-id>/_integration` per repo (outside the main tree so git never sees them as untracked); artifacts and reports under `~/.cache/fleet/tasks/<task>/`. Attempt snapshots are refs under `refs/fleet/` in the repo, removed with their pipeline.
- Pinned release copies of the two plugins, for the production hub, under `~/.local/share/fleet/<version>/`.
- Config in `~/.config/fleet/` (§12); secrets in the mod's `userConfig` sensitive fields. Endpoint keys for remote endpoints reach fleetd from the hub mod's `options` at `attach`, held in memory only, never written by fleetd. The local endpoint needs none.
- The socket path is `userConfig` in both plugins, so the dev hub can point at its own fleetd. `$.store` holds only mod-local settings. `$.state` holds pane state.

## 9. UI (client role only)

- `AbovePrompt` band: `fleet: 3 running · 2 queued · 1 ask · llama-router: Flash-Next busy`.
- `/fleet` pane: task tree for the current project with state, agent type, model, attempt, age; global summary header; hotkeys for detail, answer, approve/deny (with scope), land, cancel, retry.
- Task detail pane: spec, state history, last tool calls, handoff, artifacts.
- Toasts for escalations and new asks. `$.ui.status` for fleetd connection state.
- Commands: `/fleet`, `/fleet status`, `/fleet answer <id> <text>`, `/fleet approve <ask> [once|task|type]`, `/fleet deny <ask>`, `/fleet grants`, `/fleet revoke <grant>`, `/fleet land <repo>`, `/fleet cancel <id>`, `/fleet retry <id>`, `/fleet endpoints`.

## 10. Mod tools

| Who | Tools | Where they run |
|---|---|---|
| chat | `fleet_assign`, `fleet_status`, `fleet_result`, `fleet_answer`, `fleet_cancel`, `fleet_retry` | client mod, over the socket |
| router | `fleet_assign`, `fleet_status`, `fleet_result`, `fleet_cancel`, `fleet_retry`, `fleet_escalate`, `fleet_answer` (facts it has authority over only); Read, Glob, Grep scoped to `~/.cache/fleet/tasks/` and the project's worktrees | hub mod-registered tools (`$.tool.register`), gated by the router type's policy |
| judges, Fable | read-only tools (§6); `fleet_verdict { decision: accept \| fix \| spec-revision \| escalate, notes }` at a gate; `fleet_answer` and `fleet_escalate` (to `fable` or `user`) for a question | hub mod-registered, gated by type policy |
| workers | `fleet_escalate`, `fleet_request_review`, `fleet_ask`, `fleet_handoff` | fleetd records, not proxied: in-process for local workers; hub mod-registered tools for Claude workers, gated by type policy |

There is no approve or land tool: those are the user's, through the pane and `/fleet`.

A tool-less router decision (`$.model.complete`) returns one JSON object, `{ actions: [{ op: create | cancel | retry | escalate | assign | answer, task?, args }], note }`, which the hub validates against fleetd's state and applies through fleetd. An unparsable or invalid reply is retried once, then escalated to the project judge.

Chat-session allowlist: `fleet_*`, Read, Grep, Glob, WebSearch, WebFetch. Everything else, SendMessage and ListAgents included, is denied with a reason that says to assign it. Denied tools cannot be hidden, so a `tool.describe` hook rewrites their descriptions to say they are delegated here, and a `prompt.compose` hook appends an orchestrator section to the chat's system prompt: what the fleet is, how to assign, that it must not do the work itself.

## 11. Mod ⇄ fleetd protocol

Three channels, each used for what it is good at.

1. **Requests to fleetd**: JSON over the Unix socket with `$.http.fetch({ socketPath })`. Every call is short (well under the 30 s fetch limit). Every `attach` carries a protocol version: the chat mod (installed copy), the hub (pinned release copy) and fleetd can be at different versions, and fleetd refuses an incompatible client with a message the band shows.
   - client: `attach { session_id, cwd, protocol }`, `detach`, `create_task`, `cancel`, `retry`, `answer`, `approve { ask, scope }`, `deny`, `grants`, `revoke`, `land`, `status`, `result`, `poll_wakes`. The chat mod calls `poll_wakes` from a `$.clock.every` poll, which is also its liveness signal; due digests come back and the mod posts them as one batched turn with `$.prompt.submit`.
   - hub: `attach { role: hub, protocol, endpoint_keys }`, which returns the agent-type registry for `$.agent.register`; `heartbeat`; `poll_work`; `claim { event_id }`; `tool_result`; `anthropic_result`; `usage`; `register_spawn`, `register_agent { agentId, task }`, `register_send`; `turn_complete { agentId, reason, handoff }`; and the calls behind the mod-registered tools: `create_task`, `status`, `result`, `cancel`, `retry`, `answer`, `escalate`, `verdict`, `request_review`, `ask`, `handoff`.
   - gate: `match_proxied_call { tool, input }` → `{ task, policy }` or no match (consumes the request); `worker_policy { agentId, tool, input }` → `{ task, policy, worktree, approved, pacing_ms }`, held up to 2 s for a pending registration (§6); `match_spawn`, `match_send`; `create_ask { task, tool, input, reason }` → ask id; `record_call { agentId, tool, input, verdict }`.
2. **Push, fleetd → hub**: the hub mod spawns a small tail client (`$.process.spawn(["node", "fleet-tail.js"])`) from `session.start` and reads events off its stdout for the session's life: `tool_call`, `anthropic_call`, `resume`. The engine's own example shows a child kept for the session's life this way. The tail dies on a hot reload and is respawned; fleetd re-sends events not yet claimed, and never a claimed one (§6, Dispatch is claimed). A `$.clock.every` poll of `poll_work` is the fallback when the tail is down.
3. **Session to session**, for one thing only: resuming a parked Claude worker with `$.session.send({ to: { agentId } })`. Chat wakes are pulled over channel 1 and the hub already has a push channel, so nothing is sent between the chat and the hub. The send is a `SendMessage` tool call underneath, allowed by the gate only when it matches a pending send in fleetd, and passed by the hub's `session.receive` on the same match. Deliveries arrive wrapped in `<cross-session-message ...>` (SPIKE.md §4); the sender's `plugin` claim is not authenticated, so nothing is keyed on it.

**Messaging is mod-provided throughout.** No model in the fleet uses the built-in SendMessage or ListAgents for fleet traffic: the chat allowlist denies both, workers get `fleet_*` tools, and every message is a fleetd record. The mod uses `$.session.send` only to resume workers, always by `agentId` from fleetd's records, never by display name. A send to a worker that is gone fails at the mod, and fleetd falls back to a new attempt from the handoff (§6, Resume fallback).

## 11a. How things get launched

| What | Launched by | Mechanism | Lifetime |
|---|---|---|---|
| fleetd | systemd user unit (`fleetd.service`), or the client mod on `session.start` when the socket is dead: `$.process.run(["setsid", "node", "fleetd.js", "--daemon"])`, the child detaching and the parent exiting at once | detached daemon; takes an exclusive `flock` on `~/.cache/fleet/fleetd.lock` before listening, so two chat sessions starting it at once get one daemon; `--daemon` redirects its stdio to its log, so `$.process.run` sees EOF | until stopped |
| hub session | fleetd, from a trusted directory, with the launch line below. It takes the id from the launch output (`backgrounded · <id> · ...`), falling back to the newest `claude agents --json` entry with that name, and uses only the stored id from then on. Health from the hub's socket heartbeat | Claude Code's own background-session manager, not a child of fleetd | On heartbeat loss: `claude stop <id>`, then a bare `claude --bg --resume <full uuid>`, which restores the saved flags. In-flight Claude workers die with it; their attempts are failed with a handoff from the tool-call log. A fleet upgrade stops and removes the old hub (`claude stop`, `claude rm`) and launches a fresh one with the new release paths, since a resume would restore the old ones. `claude respawn` is only for a Claude Code upgrade, where the paths do not change |
| router / judge call | hub mod, on an `anthropic_call` event it claimed | `$.model.complete` (tool-less) or `$.agent.spawn` of a `fleet:*` type with `background: true` | one call or one subagent run |
| Claude worker | hub mod, same | `register_spawn`, then `$.agent.spawn({ subagentType: "fleet:<type>", prompt, name, cwd: worktree })`; spawn resolves at once because the type is `background`, and the mod registers the `agentId`; result arrives on `turn.complete` by `agentId`; a parked worker is resumed by `$.session.send({ to: { agentId } })` | one task attempt |
| local worker | fleetd | an in-process async loop against the endpoint; tools proxied to the hub over the tail | one task attempt |
| merge and land script | fleetd; land only on the user's approval | fleetd child process, output to a report file; merge tests inside the sandbox | one run |

Hub launch line (production; the dev hub uses `-n fleet-hub-dev`, the repo folders and its own socket):

```
claude --bg -n fleet-hub \
  --plugin-dir ~/.local/share/fleet/<version>/mod \
  --plugin-dir ~/.local/share/fleet/<version>/mod-gate \
  --model haiku --permission-mode default \
  --tools "" \
  --setting-sources "" --strict-mcp-config --mcp-config ~/.local/share/fleet/<version>/hub-mcp.json \
  --exclude-dynamic-system-prompt-sections \
  --settings '{
    "pluginConfigs": {
      "fleet":      { "options": { "role": "hub", "socket": "<socket>" } },
      "fleet-gate": { "options": { "socket": "<socket>" } }
    },
    "env": {
      "CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS": "<n>",
      "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
      "CLAUDE_CODE_DISABLE_CLAUDE_MDS": "1",
      "CLAUDE_CODE_DISABLE_BUNDLED_SKILLS": "1",
      "CLAUDE_CODE_DISABLE_AUTO_MEMORY": "1"
    }
  }'
```

`--tools ""` stays only if §15 confirms it leaves the pool intact. `--setting-sources ""` and `--strict-mcp-config` keep the user's settings hooks, installed plugins and MCP servers out of the hub, pending the §15 check that they do and that OAuth still works; `--bare` and `--restricted` are unsuitable (the first forces API-key auth, the second confines file tools to the working directories). The environment goes in `--settings` `env` rather than fleetd's process environment, because a bare `--resume` restores saved flags and the hub is not fleetd's child.

A plugin cannot start a teammate (`isTeammate` is pinned to the Agent tool's own call), which is one more reason the hub is a session of its own rather than an agent inside one.

## 12. Config (`~/.config/fleet/`)

- `endpoints.json`: `{ name, base_url, api: openai | anthropic | ollama | claude-code, key_ref?, discovery: static | dynamic, models: [{ id, slots, max_parallel, max_total, interleave_max_tokens, ctx_budget_fraction, speed_class, quality_class, roles[], quirks{}, token_weight? }] }`. `claude-code` is the hub's engine, which fleetd never calls and which has no `base_url`; `anthropic` is reserved for endpoints that speak the Anthropic API directly. Discovery fills context length, max output, reasoning levels, tool support; config adds the rest. Live in v1 for the `claude-code` endpoint: `rate { rpm?, tpm? }`, `budget { windows: [{ span_s, weighted_tokens }], usd_per_day? }`, `pacing { base_ms, max_ms ≤ 5000 }`, per-model `token_weight`. Later-phase fields, reserved now: `access: key | oauth | free`, `refresh_s` for a dynamic model list.
- `agents/<type>.json`: `{ name, model: endpoint/id, system_prompt_file, tools[], bash_prefixes[], diagnostics?: true, network?: true, home_binds?: [{ path, writable? }], mcp: ["server:tool"], skills[], effort, budget, scope: project | global, local_equivalent?: <type> }`.
- `skills/<name>.md` for local workers.
- `loops.json`: detection thresholds. `merge.json`: per-repo test command, integration branch and land target branch.
- `policy.json`: ask timeouts per kind (permission, question), the aged-approval wake threshold, attachment expiry in missed poll intervals, the registration wait (2 s).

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
    .claude-plugin/plugin.json   userConfig: fleetd socket
    hooks/register.ts, *.test.ts
  fleetd/              Node 22 daemon
    src/               scheduler, store, loops, socket, tail client, sandbox wrapper, commits and snapshots, merge and land runner
    test/
  config.example/      endpoints.json, agents/, skills/, loops.json, merge.json, policy.json
  systemd/fleetd.service
```

`mod/types/index.d.ts` is ours: the mod's own `$.state` contract. `*/.claude-plugin/types/` is the engine's, laid on each load and never edited.

- The mod is developed from the repo with `--plugin-dir mod/` on a dev hub (`fleet-hub-dev`, its own fleetd socket) and a chat session, so edits hot-reload in both; the production hub runs a pinned release copy. Validate with `claude plugin validate mod/` and type-check with `tsc -p mod/` once the engine has laid its types beside it.
- Mod behaviour is tested with `claude plugin test`: the allowlist guard, the `tool.check` policy, deny-and-replay, `session.send` and `session.receive` handling, the pane under `terminal` and `desktop`.
- fleetd is tested with Node's test runner against an in-memory SQLite and a fake endpoint that mimics `/v1/models`, `/props`, `/status` and streaming chat completions, including swap latency and `timings`.
- End to end: the §14 spike, then one real feature through the full phase pipeline on a scratch repo.

## 12b. Later phases

- A cloud messaging platform client (Discord, Telegram or another) for digests, answers and approvals, owner-only.
- Spec drafting support for the chat (v2): what the chat and the user need beyond `fleet_assign` to draft a spec and acceptance well, such as templates, a read-only explorer task over the project, or a spec review by the project judge before tests start.
- More endpoints: budgeted paid APIs, endpoints with a dynamic free-model list and changing access, Ollama-API hosts, third-party endpoints speaking the Anthropic API (`api: anthropic`). The rate, budget and pacing levers built for the `claude-code` endpoint in v1 extend to them, and they get `X-Conversation-Id` like the local endpoint.
- More than one model resident on the local endpoint; `slots` per model and the swap rule generalise to a per-endpoint capacity set.
- Model benchmarking tasks that refresh `speed_class` and `quality_class` from observed throughput and review outcomes.

## 13. API constraints that shaped this (Claude Code 2.1.295)

Installed is 2.1.296; the load-bearing facts below are re-checked at the start of §16 step 3 and this version updated.

- `$.agent.spawn` / `$.model.complete` use the session's own Anthropic client; no per-agent endpoint. Hence fleetd owns local loops and a hub session owns Anthropic work.
- Hook budget 10 s; `$.http.fetch` 30 s and non-streaming. Hence polling everywhere and nothing blocks on a human.
- `$.process.spawn` children die on hot reload; fleetd is daemonized and reconnected over `socketPath`, and runs every long git operation itself.
- `$.store` is 4 MiB total; `$.fs` 4 MiB per file, no append. Hence SQLite.
- Tools cannot be hidden from a model, only denied and re-described; `agent.offer` hides fleet agent types from the Agent tool.
- `tool.check` answers allow/deny per call; `AskUserQuestion`-class tools cannot be dismissed by a hook.
- A detached background session has no one at its surface: an `ask` that reaches the dialog blocks that call until someone attaches, while timers and other work continue. The hub never lets one reach it.
- `session.receive` can `{ consumed }` a delivery so it never reaches the model; `$.process.spawn` can keep a child for the session's life and stream its output, but the child dies on hot reload.
- A plugin's own hooks are skipped on every event its own code raised, including the whole loop of a worker it spawned (`re-entry ... origin fleet` in the debug log). Another plugin's hooks run there as `nested in <plugin>` with `next.origin` naming it. A worker the main loop spawns through the Agent tool is seen by every plugin's hooks, with `origin.plugin: 'engine'` and `agentId` set.
- A `--bg` session loads the user's installed plugins and runs their hooks unless excluded (§11a).
- `$.tool.call` ignores a supplied `tool_use_id`; `$.agent.spawn` is an `Agent` tool call; `$.session.send` is a `SendMessage` tool call. All three pass through `tool.check`.
- `--bg` ignores `--session-id`; `--resume` with flags or a short id starts a copy.

## 14. Spike (done 2026-10-09)

All four items ran against the real engine and the real endpoint; results and numbers are in SPIKE.md. The spike code stays in `mod/`, `mod-gate/` and `fleetd/` as the starting point for the real implementation.

## 15. Open questions

To verify against the engine at the start of the step that needs it (§16):

- Resuming a finished background worker with `$.session.send({ to: { agentId } })`, and whether that delivery reaches the hub mod's own `session.receive` or is skipped as re-entry. If resume is unavailable, the fallback is a new attempt (§6, Resume fallback).
- `$.session.messages({ agentId })` for handoffs.
- Whether `$.agent.spawn`'s `cwd` sets a worker's Bash cwd (moot if the next item holds, since the sandbox wrapper sets it).
- Whether the gate's `tool.call` may rewrite a Claude worker's Bash input into the sandbox wrapper, and whether `tool.call` runs before or after `tool.check`. If the rewrite comes first, `tool.check` sees the wrapped form and looks up the original in fleetd; if it comes after, the rewrite must not change what was approved. If no rewrite is possible, Claude worker types need another sandbox route before they get Bash.
- Whether `--tools ""` leaves intact the pool `$.tool.call` and worker `tools` lists draw from.
- Whether `$.mcp.call` passes through `tool.check` with `origin.plugin = fleet`. If not, fleetd enforces the per-type `server:tool` allowlist before dispatch.
- Hub isolation: whether `--setting-sources ""` with `--strict-mcp-config` keeps installed plugins, settings hooks and MCP servers out of the hub while OAuth keeps working, and whether built-in plugins (the spike hub ran `cc-plugin-agents-md` and `cc-plugin-diff`) need excluding too.
- Whether `--settings` `env` reaches the background session's environment early enough for `CLAUDE_CODE_*` variables read at startup, and is restored by a bare `--resume`.
- `$.prompt.submit` in the chat session while a turn is running or while the user has typed but not sent a prompt: queued, refused or interleaved. Digest delivery depends on it.
- That `claude stop` then a bare `--resume` is clean for a hub whose heartbeat stopped while the session was still running.
- The usage fields on `$.model.complete` results and `turn.complete`.
- `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` behaviour, and the variable that drops the Claude Code marker (`CLAUDE_CODE_ATTRIBUTION_HEADER` and `CLAUDE_CODE_SIMPLE` are the nearest candidates in this build).

Outside this repo: llama-router's session correlation and KV-cache save and restore across swaps, keyed on `X-Conversation-Id`, being designed on the router side; and passing llama.cpp's `timings` through, or keeping them per conversation, for active time (§4).

## 16. Implementation order

Each step ends with something runnable and tested before the next starts.

1. **fleetd core**: config loading (`endpoints.json`, `agents/*.json`, `loops.json`, `merge.json`, `policy.json`), endpoint discovery and monitors, SQLite schema (tasks, attempts, deps, transcripts, tool calls with claim state, asks, approvals and grants, attachments, events, observations, usage), task DAG and state machine including the judge gates, socket API with all three request groups (client, hub, gate), claim protocol, protocol version, attachment liveness, daemon lock, tail client. Fake-endpoint tests.
2. **fleetd local loop and git**: streaming OpenAI-compatible loop with per-type system prompt (stable prefix first) and trimmed tool schemas, `X-Conversation-Id` per agent session, proxied tool calls with claimed dispatch and duplicate serialisation, bubblewrap wrapper (fleetd's, for proxied Bash and merge tests), gate commits and attempt snapshots, merge and land runner with recovery, loop detection on write-tree hashes, active-time accounting from endpoint timings, handoff on budget, scheduler with swap grace, per-model limits and observations.
3. **mod hub role and mod-gate, together**, since nothing runs in a detached hub without the gate. First re-check the §13 facts on the installed version, then verify the §15 engine items. Hub: launch flags and isolation, attach and heartbeat, tail reader with claim and poll fallback, proxied-call executor, Anthropic executor (router calls with the decision schema, judge spawns, Claude worker spawns, resume by message), mod-registered `fleet_*` tools, usage reporting and pacing, spawn and `agentId` registration, `session.receive` consumer. Gate: policy from fleetd (unique pending-call match, `agentId` lookup with registration wait), `Agent` and `SendMessage` rules, engine-origin worker deny, asks and approval records, `record_call` and the stop-on-streak deny, Bash wrapper rewrite and policy, pacing delay, `.catch` fail-closed, `claude plugin test` coverage.
4. **mod, client role**: allowlist guard, `prompt.compose` and `tool.describe`, `fleet_*` tools, attach with cwd, detach, re-attach on `/clear`, `session.compact` hook, wake polling and digest handling.
5. **UI**: band, `/fleet` pane and task detail, commands (approve with scope, deny, grants, land and retry among them), toasts.
6. **Launchers**: fleetd systemd unit and in-mod fallback, release copy for the production hub, hub launch with the stored id, resume, upgrade as a fresh hub, `config.example/`.
7. **End to end**: one real feature through the phase pipeline on a scratch repo, then the first real task.
