# Fleet orchestrator mod — design

Living document. Design settled 2026-10-09; spike done the same day (SPIKE.md); first and second design reviews folded in 2026-10-09; local workers moved from a hand-built loop to `claude -p --bare` processes on 2026-10-09.

## 1. Goal and principles

A Claude Code mod that turns an interactive session into a delegating orchestrator over a fleet of agents, some on Anthropic models, some on local models behind an OpenAI-compatible endpoint.

- The chat session discusses and assigns. It does not do the work. A tool allowlist on the chat session enforces this.
- Every agent gets only the tools, MCP servers and skills its type declares. The hub's main loop has no role, so it gets no tools.
- Approvals are human-only. No model, chat or router, can answer a permission ask.
- Only the chat session is long-lived from the user's point of view. Workers are one task attempt each. Router and judge are stateless over the task store. The hub is long-lived but its own model loop never runs.
- Every worker runs inside a Claude Code engine: Claude workers as hub subagents, local workers as `claude -p --bare` processes pointed at the local endpoint. Nothing in the fleet runs a model loop of its own.
- One permission path and one audit trail: every worker tool call that touches the machine, local or Anthropic, goes through the engine and the warden's `tool.check` in the process that made it. The `fleet_*` tools only write fleetd records (§10).
- Workers never move a git ref. fleetd commits at the pipeline's judge gates (§4), and only a land the user approved touches the user's branch.
- Results reach the chat as digests, never raw transcripts.

## 2. Topology

```
 chat session(s)                      fleetd (Node 22 daemon)                 hub session
 ┌────────────────────┐   socket    ┌──────────────────────────┐   socket   ┌─────────────────────────┐
 │ fleet mod (client) │◄───────────►│ scheduler                │◄──────────►│ fleet mod (hub role)    │
 │  allowlist guard   │             │ task store (SQLite)      │            │  Anthropic executor:    │
 │  fleet_* tools     │             │ local worker launcher    │            │   router, judge, Fable, │
 │  panes, band       │             │ pending-asks queue       │            │   Claude workers        │
 │  ask answering     │             │ endpoint monitors        │            │  no UI                  │
 └────────────────────┘             │ hub supervisor           │            │ fleet-warden plugin:      │
   connects/disconnects             │ merge and land runner    │            │  tool.check policy      │
                                    │ gate commits, snapshots  │            └─────────────────────────┘
                                    │ sandbox (bwrap)          │
                                    └──┬──────────────┬────────┘
                   stdin/stdout        │              │ /props /status /slots /v1/models
                   stream-json         │              │ (monitoring only, no completions)
                                       ▼              ▼
 local worker processes, one per attempt, each inside bwrap          localhost:11434/v1 (llama-router)
 ┌─────────────────────────────────────────────────────┐  /v1/messages   Anthropic Messages API and
 │ claude -p --bare, cwd = worktree, ANTHROPIC_BASE_URL │───────────────► OpenAI-compatible, one model
 │  fleet mod (worker role): fleet_* worker tools      │  X-Conversation-Id   loaded, swaps on request
 │  fleet-warden plugin: tool.check policy               │                 + future endpoints
 └─────────────────────────────────────────────────────┘
 phase 2: a cloud messaging platform bot (Discord, Telegram or another) = another fleetd client (digests out, answers and approvals in, owner-only)
```

- **fleetd** is global: one per user, daemonized, outlives mod reloads and sessions. It owns the SQLite store, the scheduler, the local worker processes, the pending-asks queue, the hub's lifecycle, every git write (gate commits, attempt snapshots, merge, land) and the bubblewrap sandbox. It never calls a model: completions go from worker processes to the endpoint, and fleetd only reads the endpoint's status routes.
- **local workers** are `claude -p --bare` processes that fleetd launches, one per attempt, with `ANTHROPIC_BASE_URL` pointing at the endpoint and a filler `ANTHROPIC_API_KEY` (`--bare` reads nothing else: no OAuth, no keychain, no installed-plugin hooks, no CLAUDE.md discovery). Each runs inside bubblewrap with cwd set to the worktree, loads the mod in `worker` role and the warden from `--plugin-dir`, speaks stream-json on stdin and stdout to fleetd, and persists its session under a per-attempt `CLAUDE_CONFIG_DIR`. The engine supplies the built-in tools, the permission path, compaction and session persistence; llama-router supplies the Anthropic Messages API (`/v1/messages` and `count_tokens`, verified 2026-10-09). Measured on 2.1.296: `--bare --exclude-dynamic-system-prompt-sections --system-prompt ""` leaves about 1200 tokens of engine prefix and the tools Bash, Edit and Read. The launch line is in §11a.
- **hub** is a Claude Code background session, launched by fleetd from a trusted directory with the one launch line in §11a, whose only job is to host the mod in `hub` role, because the session credential never leaves the engine. Its main loop is never prompted; all Anthropic work runs from `session.start` via `$.agent.spawn` and `$.model.complete`. Verified (SPIKE.md §1): it starts idle with no prompt, `session.start` fires at once, timers and a spawned child keep running, `$.agent.spawn` works from a timer. It survives chat sessions and fleetd restarts, is listed by `claude agents --json`, and can be opened with `claude attach <id>`. Resume, restart and upgrade are in §11a. `--plugin-dir` folders are watched, so the mod hot-reloads there. A reload kills the tail and any in-flight call, so the production hub loads a pinned release copy (`~/.local/share/fleet/<version>/mod` and `.../mod-warden`), and only a dev hub (`fleet-hub-dev`, against its own fleetd socket) loads the repo folders. `--model haiku` only makes an accidental main-loop turn cheap; every agent type names its own model. The main loop has no tools and every delivery addressed to it is consumed (§6, Hub main loop), so an accidental turn can do nothing. The hub is isolated from the user's own setup: no user, project or local settings, no installed plugins, no MCP servers beyond the mod's own (§11a). The spike hub ran the hooks of the user's installed plugins, which this rules out.
- **fleet-warden** is a second, tiny plugin loaded beside the mod in every engine process that runs fleet work: the hub and every local worker. The engine skips a plugin's own hooks on everything its own code raised, including every call in the loop of a worker it spawned, but another plugin's hooks run on those calls with `next.origin.plugin` naming the mod. So the mod acts and the warden judges: the warden's `tool.check` is the one permission policy for fleet-spawned Claude workers in the hub and for the model's calls in a local worker process, where `userConfig.task` names the task. It has its own `userConfig.socket` and its own request group to fleetd (§11).
- **chat sessions** are thin clients. Several may attach; none is special. A chat mod attaches with its `$.session.id()` and cwd, and re-attaches whenever that id changes (`/clear` and `/new` fire `session.end` with `reason: 'clear'` and no `session.start` after it, so the mod re-reads the id on the next `turn.start`). fleetd maps the cwd to a project (its repo root, or none). A chat can create and see tasks in any project (chat scope is global). Wakes are pulled, not pushed: the chat mod polls fleetd (§11). A project's digests go to the newest live chat attached in that project, else to the newest live chat anywhere, and are held while no chat is live. An attachment is live while it polls; one that misses `policy.json`'s number of poll intervals expires, and `session.end` detaches cleanly.
- **Why these processes.** The hub holds what only an engine with the Anthropic credential has: `$.agent.spawn`, `$.model.complete`, the built-in tools and the subagent loop. A local worker is an engine too, so it gets the built-in tools, the permission path, compaction and session persistence for free, and no credential question arises because `--bare` reads only the filler key. fleetd holds what no engine process can: listen on a socket (nothing in `$` accepts a connection), keep real storage (`$.store` 4 MiB, `$.fs` 4 MiB per file, no append), keep a worker process or a git operation running through a mod reload or a hub respawn, and schedule across all of them. Routing and judgement live in the hub because they are Anthropic model calls.
- One mod codebase, role from `userConfig`: `client`, `hub` or `worker`.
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
| local workers | per agent type | one task attempt | project | `claude -p --bare` process launched by fleetd, cwd `<worktree>`, in bubblewrap, `--permission-mode dontAsk` |
| Claude workers | per agent type | one task attempt | project | hub subagent, `cwd: <worktree>`, `permissionMode: dontAsk` |

An attempt is one worker's run of one task, and the word means nothing else in this document. `max_attempts` bounds failed attempts: a park (`needs-approval`, `needs-input`), a resume, and a continuation after a clean handoff do not use it up. A judge sending work back creates a new task node, not a new attempt.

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

- **judge-tests** accepts, and fleetd commits the tests to the pipeline branch; or sends them back with notes as a new `tests` node appended with deps, bounded by `review_rounds`; or escalates.
- **judge-phase** runs once review ⇄ fix has converged (the reviewer accepts). It accepts, and fleetd commits the work and queues the merge; or tasks a fix with notes, which restarts the review ⇄ fix cycle; or escalates.

An implement task may call `fleet_request_review`; the router appends review and fix nodes with deps. Every node of one pipeline works in the root's worktree on the root's branch, in DAG order.

A spec flaw or a nontrivial architecture call, raised by a worker (`fleet_escalate`), a reviewer or a judge, goes to a spec-revision task (kind `spec`) run by the project judge, then Fable if the judge cannot settle it, then the user. A revised spec restarts the pipeline from tests on the same worktree and branch; committed tests are revised, not discarded.

### Commits and snapshots

Workers never commit. fleetd commits at the two gates, with a message built from the task record (pipeline, phase, task ids, the judge's notes). It always passes an explicit `GIT_DIR` and `GIT_WORK_TREE` from its own records, never relying on the worktree's `.git` file, which a worker could have rewritten.

Every attempt's end (done, failed, or stopped with a handoff) and every park (`needs-approval`, `needs-input`, which does not end the attempt) is also snapshotted, off the branch: fleetd adds the tree to a temporary index (`GIT_INDEX_FILE`, `git add -A`, which respects `.gitignore`), runs `git write-tree`, and `git commit-tree` onto the branch head, stored as `refs/fleet/<task>/<attempt>`. Snapshots are a failed attempt's rollback point and the diff between attempts that the router and judges are shown; the same write-tree is the loop detector's file-tree hash. They are deleted when the pipeline is merged or cancelled. A retry starts from the failed attempt's tree with its handoff, unless a judge rolls back to a snapshot or the last gate commit (choosing a rollback is a judgement call, so not the router's).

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

Defaults: 3 review/fix rounds, 2 attempts per task, 45 min of active time per local task. Active time is the time the endpoint spends serving the task's requests plus the task's own tool runs; queueing for a slot, swaps, and parking in `needs-approval` or `needs-input` do not count. Serving time comes from the endpoint, not from the worker's request latency, which includes queueing inside llama-router: llama.cpp's `timings` (`prompt_ms` + `predicted_ms`), kept by llama-router per `X-Conversation-Id` and read by fleetd (§15), since the engine, not fleetd, receives the final chunk. When timings are absent, fleetd uses the `duration_api_ms` the worker reports in its stream-json result minus the queueing it observes on `/status`.

Triggers: rounds exhausted; tests still failing after attempts; worker self-reports; out-of-policy need; context budget hit without a clean handoff; active-time limit; loop detection (below).

### Loop detection

Local workers (fleetd reads the worker's stream-json output, which carries every `tool_use` block, every tool result and, with `--include-partial-messages`, the text as it streams):

- A call sequence (names + normalised inputs) of length 1 to k repeated r times in a row while the worktree's file-tree hash stays unchanged. fleetd recomputes the hash after every call that can change files, with `git write-tree` over a temporary index (incremental, respects `.gitignore`). This covers a single repeated call, an Edit/Write that changes nothing, and a test loop that fails the same way with no fix in between; re-running tests after a real edit is not a loop.
- Same tool error N times in a row.
- Thinking or output run past 16k tokens with n-gram repetition above a threshold.
- No new artifact or diff over X minutes of active time (backstop).

On trigger: stop the process (`SIGTERM`, then `SIGKILL`), build the handoff from the transcript, mark the attempt failed with the trigger, let the scheduler decide retry or escalate. The front-end's own `/status.reasoning_recoveries` counter is logged alongside.

Both kinds get the error streak, counted per task from the warden's `record_call` stream with warden denies included. Anthropic models rarely repeat themselves, but they do retry a denied or failing command in variants. On trigger the warden denies every further call for that task with a reason telling the worker to stop, and the attempt fails with the trigger when the turn ends (the stream-json `result` for a local worker, `turn.complete` for a Claude worker). Beyond that, Claude workers rely on `maxTurns`, the token budget and the engine's own compaction, since their stream is not visible to fleetd.

Thresholds: sequences up to k = 4 calls repeated r = 3 times (starting values, to tune), error streak 4, 10 min of active time with no new diff or artifact; all of them and the n-gram window live in `loops.json`.

## 5. Scheduler

Endpoints are the unit of capacity. Each endpoint has models, a per-model `slots` from config (discovery does not publish it), and a live monitor.

- **llama-router** (`localhost:11434`): a semi-custom front-end over llama.cpp, not Ollama and not llama-swap. One model loaded, one slot. Live state from `/props` (loaded model, `total_slots`, `n_ctx`), `/status` (`busy`, `queued`, `phase`, `reasoning_recoveries`), `/slots`. `/api/version`, `/api/tags` and `/api/show` work; `/api/chat`, `/api/generate` and `/api/ps` do not. Swapping and queuing are the endpoint's; a load/unload endpoint exists but fleetd never calls it. llama-router also owns KV-cache handling across swaps, keyed on the conversation id below; save and restore across swaps is designed on the router side (§15).
- **Conversation id**: every worker process fleetd runs against a non-Anthropic endpoint, local or a cloud API, gets its own unique opaque id, sent as `X-Conversation-Id` on each request through `ANTHROPIC_CUSTOM_HEADERS` in the process environment, so the endpoint can correlate and timestamp that conversation's requests. A process that takes over from a failed one is a new attempt with a new id. Anthropic agents run in the hub on the engine's own client, which has its own logic for this.
- **Swap on idle, with a short grace**: fleetd holds back work for model B only for a short grace period while model A's running tasks are between requests (a tool run), never until A fully drains, so agents waiting on B do not sit idle for long. The model with the most ready work (then priority) goes next; phases still tend to batch by model.
- **Per-model limits** from config: `max_parallel` active tasks and `max_total` assigned tasks, parked ones included. Tasks interleave freely on a slot while their contexts are under `interleave_max_tokens`; above it a task keeps the slot for consecutive turns until it blocks on something long (a tool run, an approval), because interleaving large contexts on one slot re-prefills them every turn.
- Ready tasks grouped by model; within a model, priority then age.
- **Anthropic** is an endpoint too (`api: claude-code`: the hub's engine, which fleetd never calls), limited by spend rather than slots. The hub reports token usage per call (`$.model.complete` results, `turn.complete`) to fleetd, which records it per model and per window. Config sets a rate and caps per window in weighted tokens (per-model weights; a subscription credential's limits are rate windows, not dollars). Levers as usage nears a cap, in order:
  1. Pacing: a delay of about a second before each send and after each response, scaled up with usage. The hub mod sleeps around `$.model.complete` and spawns; for a Claude worker's own turns, the warden sleeps before answering the worker's `tool.check`, which delays its next request. `pacing.max_ms` is capped at 5 s so that pacing, the registration wait (2 s, §6) and the fleetd round trip stay well inside the 10 s hook budget.
  2. Slower starts: new Anthropic tasks start at a reduced rate.
  3. Steering: the router prefers an agent type's `local_equivalent` for new starts.
  4. Hard cap: new Anthropic starts queue, in-flight work finishes, and the chat is told.
- fleetd records observed load time and throughput per model as scheduler tie-breakers.

## 6. Permissions and sandbox

Every worker's tool calls are made by the engine it runs in: a Claude worker's by the hub, a local worker's by its own `claude -p` process. In both the warden plugin's `tool.check` judges them against the task's policy from fleetd, and the `fleet_*` worker tools are mod-registered in the same process and write fleetd records (§10). Nothing is proxied.

Constraints that shape this: `$.http.fetch` times out at 30 s and a hook has a 10 s budget. Nothing in the mod blocks on a human. Facts verified in the spike (SPIKE.md §2): a plugin's own hooks never see its own calls or its spawned workers' loops, so the warden plugin judges them; a hook `allow` overrides an engine `ask`, so no dialog ever opens for an approved call and no `--add-dir` is needed; a hook `deny` overrides a settings allow rule; `$.agent.spawn` and `$.session.send` are `Agent` and `SendMessage` tool calls underneath and pass through the same warden.

- **Who the warden is judging.** In a local worker process the warden's `userConfig.task` is set, and every model-originated call is that task's; the warden asks fleetd for the policy with `worker_policy { task, tool, input }`. In the hub, `next.origin.plugin === 'fleet'` with `agentId` set is a fleet-spawned Claude worker's own call, looked up by `agentId`; with `agentId` absent it is the mod's own `Agent` or `SendMessage` call (spawn or resume), allowed only against a pending registration. A call with `agentId` set and any other origin comes from a worker the hub's main loop spawned through the Agent tool (SPIKE.md §1, test 5); nothing legitimate does that, so the warden denies it. Any other call is the chat's model and gets the engine's verdict beneath, tightened by the chat guard; the hub's main loop has no tools (Hub main loop, below).
- **Dispatch is claimed.** Events reach the hub over the tail and, while the tail is down, the `poll_work` fallback, so one event can arrive twice. Before running one, the mod sends `claim { event_id }`; fleetd answers ok exactly once per event, and the mod drops the event otherwise. A delivered but unclaimed event is re-sent after a reconnect; a claimed one never is. A claimed `anthropic_call` or `resume` whose result never arrives (hot reload, hub respawn) is failed by fleetd when the hub re-attaches. Local workers need none of this: their turns arrive on stdin and their output on stdout, with the process as the correlation.
- **Correlating a worker's call** uses `agentId`. Before spawning, the mod registers the pending spawn with fleetd (`register_spawn`); the warden's allow of the matching `Agent` call marks it allowed and awaiting an id; `$.agent.spawn` resolves with the `agentId`, and the mod registers `agentId → task` (`register_agent`). The worker's loop starts at once, so its first call can reach the warden before that registration: fleetd holds a lookup for an unknown `agentId` for up to 2 s while any spawn is awaiting its id, and answers no-task (deny) at once when none is.
- **Policy per agent type**, evaluated in the warden's `tool.check`: `allow` for file tools whose resolved real path is inside the task's worktree and for Bash matching the type's command-prefix allowlist; `deny` for out-of-policy, including file-tool writes to `<worktree>/.git`; `needs-human` for the grey zone. For a local worker the sandbox already confines paths (Sandbox, below), so the path check there is a second line and a clearer error. `Agent` and `SendMessage` are allowed only for the hub mod's own calls (`agentId` absent) that match a pending spawn or send in fleetd, and `Agent` only for `fleet:*` types; a worker gets neither (a Claude worker by `agentId`, a local worker by not having them in `--tools`). The warden reports every worker call and its verdict to fleetd (`record_call`) for the audit trail and the error streak (§4).
- **Grey zone**, both kinds: an engine's loop cannot be paused, and a warden deny reaches the model as a tool error (verified). Workers run `permissionMode: dontAsk` so nothing can reach a dialog in a headless process. For what policy marks needs-human, the warden creates the ask (`create_ask`) and the deny reason tells the worker to end its turn with `awaiting-approval`; fleetd sees the turn end (the stream-json `result` for a local worker, `turn_complete` from the hub for a Claude worker), the task parks in `needs-approval`, and approval resumes the worker with a message: the next user turn on the local worker's stdin (`--input-format stream-json`, the process stays alive while parked), or `$.session.send({ to: { agentId } })` for a Claude worker. On approval fleetd records `{ task, tool, normalised input, expires }` and the warden allows one matching call; the resume message quotes the approved call and tells the worker to retry it verbatim. A retry that does not match goes through policy again and may raise a second ask. Denial on answer or timeout is delivered the same way as a message saying so.
- **Approval scope.** Whoever approves picks the scope: once (that call), task (the command prefix, for the rest of the task) or type (the prefix joins the agent type's allowlist as a grant in fleetd's store, for every task of that type until revoked with `/fleet revoke`). Without it a worker that runs the same grey-zone command repeatedly raises the same ask repeatedly.
- **Resume fallback.** A parked local worker whose process is gone (fleetd restart, crash) is resumed as the same session with `claude -p --resume <session id>` and the pending message, the session being persisted under its `CLAUDE_CONFIG_DIR`. If that fails, or a finished Claude worker cannot be resumed by `agentId` (§15), fleetd starts a new attempt from the handoff with the approval or answer already recorded; the parked attempt did not fail, so `max_attempts` is unchanged (§3).
- Workers never get `AskUserQuestion` or `ExitPlanMode`: Claude workers list them in `disallowedTools`, local workers get only the type's `--tools`. `fleet_ask` replaces them: it records the question and returns text telling the worker to end its turn with `awaiting-input`; the task parks in `needs-input` when the turn ends, and the answer resumes the worker by message, as in the grey zone.
- **Sandbox**: a command-prefix allowlist cannot confine a worker that can write files, since a test runner runs whatever the worker wrote, so a local worker's whole `claude -p` process runs inside bubblewrap, and its file tools and Bash are confined by the mounts rather than by checks. Mounts: the worktree read-write, as cwd; the repo's git dir read-only, so `status`, `diff`, `log` and `show` work and nothing can move a ref (verified, SPIKE.md §5); the `claude` binary, Node and the two pinned plugin dirs read-only; `$HOME` a tmpfs with only the toolchain dirs the type declares (`home_binds`, read-only unless marked writable) bound in, so credentials under `~/.claude`, `~/.ssh` and `~/.config` are out of reach; the attempt's `CLAUDE_CONFIG_DIR` and the task's artifact dir writable; fleetd's socket bound in for the warden and the worker tools; a private `/tmp`; the rest of the filesystem read-only. Network is unshared (`--unshare-net`, loopback only). The endpoint is reached over a Unix socket that llama-router also listens on, bound into the sandbox and bridged to `127.0.0.1:11434` inside the namespace by a small forwarder the sandbox starts before `exec`ing `claude`, so `ANTHROPIC_BASE_URL` is unchanged and a Bash command inside can reach the endpoint and nothing else; a type that declares `network` runs without `--unshare-net` (§15 verifies the forwarder route). fleetd builds the bubblewrap line, since it knows the worktree, the mounts and the type's flags. For a Claude worker, which runs in the hub, the warden's `tool.call` rewrites the model's Bash command into a bubblewrap wrapper with the same mounts and the worktree as cwd; whether it may, and the order of that rewrite against `tool.check`, are open (§15), and until settled Claude worker types do not get Bash. The merge script's test run uses the same wrapper over the integration worktree.
- **Bash policy**, on top of the sandbox, checks the command: the type's command-prefix allowlist; `cd` denied; `git config`, `git commit`, `git update-ref`, `git branch -f|-D`, `git push` and `git remote` denied with a reason (the read-only mount is the real control; the reason tells the worker that fleetd commits); any absolute or `..` path must resolve inside the worktree. A global `diagnostics` prefix set (`rocm-smi`, `nvidia-smi`, `df`, `free`, `ps`, `uptime`) is available to types that declare it, outside project scope; it needs the device nodes bound in. The warden's `allow` means the engine's compound-command prompt never fires.
- Read-only types (judges) get Read, Grep, Glob with path checks and Bash limited to `git log|diff|show|status` and the diagnostics set if declared.
- MCP: a local worker gets the type's servers with `--mcp-config <file> --strict-mcp-config`, written by fleetd per type; a Claude worker gets the servers listed in the mod's manifest. In both the warden's `tool.check` sees MCP tools as ordinary calls and checks them against the type's `server:tool` allowlist.
- Skills: `AgentSpec.skills` for Claude workers; for local workers fleetd writes the skill markdown into the `--system-prompt-file` from the config skills dir.
- **Who answers.** A permission ask (`needs-approval`) is answered only by a human: the pane or `/fleet approve|deny`, and in phase 2 a messaging-platform bot restricted to the owner's user id. A worker's question (`fleet_ask`) climbs router → judge → Fable → user. The router answers only facts it has authority over (what the task store records); anything needing judgement goes to the project judge, which answers it, marks it user-only and skips Fable, or passes it to Fable; Fable answers or passes it to the user. The user answers through an attached chat (the chat model's `fleet_answer`, the pane or `/fleet answer`). Timeouts for both kinds are in `policy.json`; on timeout a permission ask is denied and escalated, and a question escalates.
- **SendMessage guard.** The built-in SendMessage tool stays available because the engine's own subagent plumbing uses it, so misuse is caught at the event instead: a `session.send` hook in both roles refuses every model-originated send (`e.origin.kind: 'model'`) from the chat session or the hub's main loop, answering `{ isDelivered: false, reason }`. It cannot see a worker loop's sends, since the mod's own hooks are skipped there (SPIKE.md §2); the warden covers those by denying `SendMessage` and `Agent` to every call with `agentId` set. Plugin-originated sends (the mod's worker resumes) pass, and the warden still checks them against fleetd's pending sends.
- **Hiding fleet types.** `agent.offer` answers `{ isOffered: false }` for every `fleet:*` type in both roles, so no model can spawn a fleet agent through the Agent tool; only the hub mod's `$.agent.spawn` does. In the hub it only matters for the main loop; worker loops have no Agent tool.
- **Hub main loop.** It has no role and gets no tools. The hub is launched with `--tools ""` if that leaves intact the pool `$.tool.call` and worker `tools` lists draw from (§15); otherwise a hub-role `tool.call` guard denies every model-originated call without an `agentId`. The hub's `session.receive` consumes every delivery addressed to the main loop (`agentId` absent), since any local session can send to it. A delivery addressed to a worker passes only when fleetd holds a matching pending send (`register_send`), and is consumed otherwise.

### Minimal context for local workers

Local models are smaller and slower, so a worker starts with the least context that lets it do the task:

- `--bare --exclude-dynamic-system-prompt-sections --system-prompt-file <file>` leaves about 1200 tokens of engine prefix (measured 2026-10-09 on 2.1.296) under fleetd's own prompt, which has the stable parts first so tasks of one type share a cached prefix: role, then the skill text the type declares. The task spec and acceptance, the worktree path and the handoff note if any go in the first user turn. No CLAUDE.md, no environment block, no installed plugins or hooks.
- Tools are the type's few only (`--tools`), and the worker mod's `tool.describe` shortens the built-in descriptions, which are long and Claude-tuned.
- No preloaded transcript.
- `CLAUDE_CODE_MAX_CONTEXT_TOKENS` is the model's context from discovery, so the engine compacts at the right point. Reasoning effort per model comes from `quirks` and is applied on the router side (A3B only accepts `high`); `--effort` is passed as well where the model honours it.

Claude workers in the hub get the equivalent: `AgentSpec.prompt` replaces the system prompt whole, `omitClaudeMd: true`, a short `tools` list, and the hub session launched with `--exclude-dynamic-system-prompt-sections` and the environment in §11a. Since workers' prompts are replaced whole and the main loop never runs, the variables that matter are `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` (sized to the fleet), `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` and the one that drops the Claude Code marker, still unidentified (§15). `CLAUDE_CODE_DISABLE_CLAUDE_MDS`, `CLAUDE_CODE_DISABLE_BUNDLED_SKILLS` and `CLAUDE_CODE_DISABLE_AUTO_MEMORY` are set for safety and not verified.

## 7. Context management

- **Workers** are one attempt. Both kinds rely on the engine's compaction, `maxTurns` (`--max-turns` for a local worker) and the token budget. A local worker's usage is visible to fleetd turn by turn in stream-json, so at a configurable fraction of the task's token budget fleetd sends it a user turn asking for a handoff note and a stop; its session persists under its `CLAUDE_CONFIG_DIR`, so a parked task survives a fleetd restart by `--resume`. A Claude worker's context fraction is not observable.
- **Router** has no transcript to compact: every decision is one call whose input is assembled from the task store to a fixed budget (`router.input_tokens`, default 8k). What goes in, in order of priority: the task record, its parent chain as one-line summaries, sibling states, the latest handoff or report, the fleet-wide summary (counts per state, endpoint state), and only then any excerpt. Anything larger than its share of the budget (a long review history, a big merge report) reaches the router as a summary produced by a summarisation task on Flash-Next or Haiku, with a pointer to the full artifact. A tool-less decision returns the action list in §10. When a decision needs tools (reading a report, listing a worktree), the router runs as a short `$.agent.spawn` with the router tools (§10); that run is one-shot, its transcript is discarded, and its conclusion is written back into the task record so the next call starts from the record, never from the run.
- **Judge** carries nothing between calls either. A judge call gets diff, tests, spec and review history, compacted to a size budget by Flash-Next summarisation when needed, and ends with `fleet_verdict` or, for a question, `fleet_answer` or `fleet_escalate`.
- **Chat** gets one batched digest turn via `$.prompt.submit` per wake. The router composes digests (Haiku, short). Full artifacts stay in the store; `fleet_result` pulls detail.
- **Chat compaction** is the one long-lived context. The chat mod hooks `session.compact` and adds instructions to keep open task ids, pending asks and the project list, and re-injects a fresh fleet summary from fleetd after the compaction so nothing about the fleet depends on the summary's accuracy.
- **Handoffs a worker did not write** are still built: for a Claude worker from `$.session.messages({ agentId })` by the hub mod at `turn.complete`, for a local worker by fleetd from the stream-json transcript it kept, so a worker that stopped or was killed still leaves a usable note.
- **Hub** main context never grows: no prompts are sent to it and every delivery addressed to it is consumed.

## 8. Storage

- SQLite in fleetd (`node:sqlite`): tasks, attempts (with their snapshot refs, and for a local worker its engine session id and conversation id), tool-call log (from `record_call` and the stream-json transcript), hub events with claim state, asks, approval records and type grants, attachments, artifacts index, endpoint observations, Anthropic usage per model and window, agent-type registry snapshot.
- Worktrees under `~/.cache/fleet/worktrees/<repo-id>/<root-task>`, plus one `<repo-id>/_integration` per repo (outside the main tree so git never sees them as untracked); artifacts and reports under `~/.cache/fleet/tasks/<task>/`; a local worker's `CLAUDE_CONFIG_DIR`, holding the engine's own session transcript, under `~/.cache/fleet/workers/<task>/<attempt>/`, kept until the pipeline is merged or cancelled. Attempt snapshots are refs under `refs/fleet/` in the repo, removed with their pipeline.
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
| workers | `fleet_escalate`, `fleet_request_review`, `fleet_ask`, `fleet_handoff` | mod-registered in the worker's own engine (worker role in a local worker's process, hub role for Claude workers), each a fleetd record over the socket, gated by type policy |

There is no approve or land tool: those are the user's, through the pane and `/fleet`.

A tool-less router decision (`$.model.complete`) returns one JSON object, `{ actions: [{ op: create | cancel | retry | escalate | assign | answer, task?, args }], note }`, which the hub validates against fleetd's state and applies through fleetd. An unparsable or invalid reply is retried once, then escalated to the project judge.

Chat-session allowlist: `fleet_*`, Read, Grep, Glob, WebSearch, WebFetch. Everything else, SendMessage and ListAgents included, is denied with a reason that says to assign it. Denied tools cannot be hidden, so a `tool.describe` hook rewrites their descriptions to say they are delegated here, and a `prompt.compose` hook appends an orchestrator section to the chat's system prompt: what the fleet is, how to assign, that it must not do the work itself.

## 11. Mod ⇄ fleetd protocol

Three channels, each used for what it is good at.

1. **Requests to fleetd**: JSON over the Unix socket with `$.http.fetch({ socketPath })`. Every call is short (well under the 30 s fetch limit). Every `attach` carries a protocol version: the chat mod (installed copy), the hub (pinned release copy) and fleetd can be at different versions, and fleetd refuses an incompatible client with a message the band shows.
   - client: `attach { session_id, cwd, protocol }`, `detach`, `create_task`, `cancel`, `retry`, `answer`, `approve { ask, scope }`, `deny`, `grants`, `revoke`, `land`, `status`, `result`, `poll_wakes`. The chat mod calls `poll_wakes` from a `$.clock.every` poll, which is also its liveness signal; due digests come back and the mod posts them as one batched turn with `$.prompt.submit`.
   - hub: `attach { role: hub, protocol, endpoint_keys }`, which returns the agent-type registry for `$.agent.register`; `heartbeat`; `poll_work`; `claim { event_id }`; `anthropic_result`; `usage`; `register_spawn`, `register_agent { agentId, task }`, `register_send`; `turn_complete { agentId, reason, handoff }`; and the calls behind the mod-registered tools: `create_task`, `status`, `result`, `cancel`, `retry`, `answer`, `escalate`, `verdict`, `request_review`, `ask`, `handoff`.
   - worker (the mod in a local worker process): `attach { role: worker, task, attempt, protocol }`, and the calls behind its tools: `escalate`, `request_review`, `ask`, `handoff`.
   - warden: `worker_policy { task | agentId, tool, input }` → `{ task, policy, worktree, approved, pacing_ms }`, held up to 2 s for a pending `agentId` registration (§6); `match_spawn`, `match_send`; `create_ask { task, tool, input, reason }` → ask id; `record_call { task | agentId, tool, input, verdict }`.
2. **Push, fleetd → hub**: the hub mod spawns a small tail client (`$.process.spawn(["node", "fleet-tail.js"])`) from `session.start` and reads events off its stdout for the session's life: `anthropic_call`, `resume`. The engine's own example shows a child kept for the session's life this way. The tail dies on a hot reload and is respawned; fleetd re-sends events not yet claimed, and never a claimed one (§6, Dispatch is claimed). A `$.clock.every` poll of `poll_work` is the fallback when the tail is down.
3. **Session to session**, for one thing only: resuming a parked Claude worker with `$.session.send({ to: { agentId } })`. Chat wakes are pulled over channel 1 and the hub already has a push channel, so nothing is sent between the chat and the hub. The send is a `SendMessage` tool call underneath, allowed by the warden only when it matches a pending send in fleetd, and passed by the hub's `session.receive` on the same match. Deliveries arrive wrapped in `<cross-session-message ...>` (SPIKE.md §4); the sender's `plugin` claim is not authenticated, so nothing is keyed on it.
4. **Process pipes, fleetd ⇄ local worker**: stream-json both ways. fleetd writes user turns (the first prompt, a resume after a park, a handoff request) to the worker's stdin and reads every assistant message, tool use, tool result, usage and the final `result` from its stdout. The process is the correlation; nothing is claimed or matched.

**Messaging is mod-provided throughout.** No model in the fleet uses the built-in SendMessage or ListAgents for fleet traffic: the chat allowlist denies both, workers get `fleet_*` tools, and every message is a fleetd record. The hub mod uses `$.session.send` only to resume Claude workers, always by `agentId` from fleetd's records, never by display name; local workers are resumed on stdin. A send to a worker that is gone fails, and fleetd falls back to `--resume` or a new attempt from the handoff (§6, Resume fallback).

## 11a. How things get launched

| What | Launched by | Mechanism | Lifetime |
|---|---|---|---|
| fleetd | systemd user unit (`fleetd.service`), or the client mod on `session.start` when the socket is dead: `$.process.run(["setsid", "node", "fleetd.js", "--daemon"])`, the child detaching and the parent exiting at once | detached daemon; takes an exclusive `flock` on `~/.cache/fleet/fleetd.lock` before listening, so two chat sessions starting it at once get one daemon; `--daemon` redirects its stdio to its log, so `$.process.run` sees EOF | until stopped |
| hub session | fleetd, from a trusted directory, with the launch line below. It takes the id from the launch output (`backgrounded · <id> · ...`), falling back to the newest `claude agents --json` entry with that name, and uses only the stored id from then on. Health from the hub's socket heartbeat | Claude Code's own background-session manager, not a child of fleetd | On heartbeat loss: `claude stop <id>`, then a bare `claude --bg --resume <full uuid>`, which restores the saved flags. In-flight Claude workers die with it; their attempts are failed with a handoff from the tool-call log. A fleet upgrade stops and removes the old hub (`claude stop`, `claude rm`) and launches a fresh one with the new release paths, since a resume would restore the old ones. `claude respawn` is only for a Claude Code upgrade, where the paths do not change |
| router / judge call | hub mod, on an `anthropic_call` event it claimed | `$.model.complete` (tool-less) or `$.agent.spawn` of a `fleet:*` type with `background: true` | one call or one subagent run |
| Claude worker | hub mod, same | `register_spawn`, then `$.agent.spawn({ subagentType: "fleet:<type>", prompt, name, cwd: worktree })`; spawn resolves at once because the type is `background`, and the mod registers the `agentId`; result arrives on `turn.complete` by `agentId`; a parked worker is resumed by `$.session.send({ to: { agentId } })` | one task attempt |
| local worker | fleetd | a `claude -p --bare` child inside bubblewrap with the launch line below, cwd the worktree, stream-json on its stdin and stdout; `claude -p --resume <session id>` with the same line after a fleetd restart | one task attempt |
| merge and land script | fleetd; land only on the user's approval | fleetd child process, output to a report file; merge tests inside the sandbox | one run |

Hub launch line (production; the dev hub uses `-n fleet-hub-dev`, the repo folders and its own socket):

```
claude --bg -n fleet-hub \
  --plugin-dir ~/.local/share/fleet/<version>/mod \
  --plugin-dir ~/.local/share/fleet/<version>/mod-warden \
  --model haiku --permission-mode default \
  --tools "" \
  --setting-sources "" --strict-mcp-config --mcp-config ~/.local/share/fleet/<version>/hub-mcp.json \
  --exclude-dynamic-system-prompt-sections \
  --settings '{
    "pluginConfigs": {
      "fleet":      { "options": { "role": "hub", "socket": "<socket>" } },
      "fleet-warden": { "options": { "socket": "<socket>" } }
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

Local worker launch line (inside fleetd's bubblewrap line, §6 Sandbox, with cwd `<worktree>`):

```
ANTHROPIC_BASE_URL=http://127.0.0.1:11434 ANTHROPIC_API_KEY=local \
ANTHROPIC_CUSTOM_HEADERS="X-Conversation-Id: <conversation id>" \
CLAUDE_CODE_MAX_CONTEXT_TOKENS=<model n_ctx> CLAUDE_CONFIG_DIR=~/.cache/fleet/workers/<task>/<attempt> \
CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
claude -p --bare --exclude-dynamic-system-prompt-sections \
  --model <model id as the endpoint lists it> \
  --system-prompt-file <built by fleetd from the type> \
  --tools <the type's tools> --permission-mode dontAsk --max-turns <budget> --effort <quirks> \
  --plugin-dir ~/.local/share/fleet/<version>/mod \
  --plugin-dir ~/.local/share/fleet/<version>/mod-warden \
  --mcp-config <type's servers, if any> --strict-mcp-config \
  --settings '{
    "pluginConfigs": {
      "fleet":      { "options": { "role": "worker", "socket": "<socket>", "task": "<task>", "attempt": <n> } },
      "fleet-warden": { "options": { "socket": "<socket>", "task": "<task>" } }
    }
  }' \
  --input-format stream-json --output-format stream-json --include-partial-messages --verbose
```

`--bare` reads only `ANTHROPIC_API_KEY`, so the filler key is the whole credential story and OAuth, the keychain, installed plugins' hooks, CLAUDE.md discovery and auto-memory are all out without further flags; `--plugin-dir` plugins still load under it (help text, 2.1.296; the §15 check confirms their hooks fire). The model id must be one the endpoint's `/v1/models` lists: the engine refuses an unknown name before any request (`unrecognized_model`, observed with a loaded alias that was not listed). After a fleetd restart the same line plus `--resume <session id>` continues a parked worker.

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
  mod-warden/            the sibling warden plugin: tool.check policy for fleet-originated calls
    .claude-plugin/plugin.json   userConfig: fleetd socket
    hooks/register.ts, *.test.ts
  fleetd/              Node 22 daemon
    src/               scheduler, store, worker launcher and stream-json reader, socket, tail client, sandbox, commits and snapshots, merge and land runner
    test/
  config.example/      endpoints.json, agents/, skills/, loops.json, merge.json, policy.json
  systemd/fleetd.service
```

`mod/types/index.d.ts` is ours: the mod's own `$.state` contract. `*/.claude-plugin/types/` is the engine's, laid on each load and never edited.

- The mod is developed from the repo with `--plugin-dir mod/` on a dev hub (`fleet-hub-dev`, its own fleetd socket) and a chat session, so edits hot-reload in both; the production hub runs a pinned release copy. Validate with `claude plugin validate mod/` and type-check with `tsc -p mod/` once the engine has laid its types beside it.
- Mod behaviour is tested with `claude plugin test`: the allowlist guard, the `tool.check` policy in worker and hub mode, the deny-and-resume path, `session.send` and `session.receive` handling, the pane under `terminal` and `desktop`.
- fleetd is tested with Node's test runner against an in-memory SQLite, a fake endpoint that mimics `/v1/models`, `/props`, `/status` and streaming `/v1/messages`, including swap latency and `timings`, and a fake `claude` that speaks stream-json on its pipes, so the launcher, the reader, parking and resume run without the engine or the GPU.
- End to end: the §14 spike, then one real feature through the full phase pipeline on a scratch repo.

## 12b. Later phases

- A cloud messaging platform client (Discord, Telegram or another) for digests, answers and approvals, owner-only.
- Spec drafting support for the chat (v2): what the chat and the user need beyond `fleet_assign` to draft a spec and acceptance well, such as templates, a read-only explorer task over the project, or a spec review by the project judge before tests start.
- More endpoints: budgeted paid APIs, endpoints with a dynamic free-model list and changing access, Ollama-API hosts, third-party endpoints speaking the Anthropic API (`api: anthropic`). The rate, budget and pacing levers built for the `claude-code` endpoint in v1 extend to them, and they get `X-Conversation-Id` like the local endpoint.
- More than one model resident on the local endpoint; `slots` per model and the swap rule generalise to a per-endpoint capacity set.
- Model benchmarking tasks that refresh `speed_class` and `quality_class` from observed throughput and review outcomes.
- A decision model as a rung on the permissions ladder: a new architecture that goes straight from latent state to a selection with a confidence, fast enough to sit inside the hook budget. It would answer grey-zone asks above a confidence threshold and pass the rest to the human. That amends the human-only rule in §1 for that rung, so the threshold, the audit record of every decision it takes and the scopes it may grant (once only, never type) are to be designed before it is added.

## 13. API constraints that shaped this (Claude Code 2.1.295)

Installed is 2.1.296; the load-bearing facts below are re-checked at the start of §16 step 3 and this version updated.

- `$.agent.spawn` / `$.model.complete` use the session's own Anthropic client; no per-agent endpoint. Hence a hub session owns Anthropic work, and local workers are separate `claude -p --bare` processes with `ANTHROPIC_BASE_URL` set, launched by fleetd.
- `claude -p --bare` against llama-router (checked 2026-10-09 on 2.1.296): `/v1/messages` and `/v1/messages/count_tokens` are served; `--system-prompt ""` with `--exclude-dynamic-system-prompt-sections` leaves about 1200 tokens of engine prefix; the default tools are Bash, Edit and Read; the model name must be one the endpoint lists; `--bare` still enumerates installed plugins in its init message while the help text says their hooks are skipped (§15 asserts it).
- Hook budget 10 s; `$.http.fetch` 30 s and non-streaming. Hence polling everywhere and nothing blocks on a human.
- `$.process.spawn` children die on hot reload; fleetd is daemonized and reconnected over `socketPath`, runs every long git operation itself, and owns the worker processes.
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

All four items ran against the real engine and the real endpoint; results and numbers are in SPIKE.md. The spike code stays in `mod/`, `mod-warden/` and `fleetd/` as the starting point for the real implementation.

## 15. Open questions

To verify against the engine at the start of the step that needs it (§16):

- Resuming a finished background worker with `$.session.send({ to: { agentId } })`, and whether that delivery reaches the hub mod's own `session.receive` or is skipped as re-entry. If resume is unavailable, the fallback is a new attempt (§6, Resume fallback).
- `$.session.messages({ agentId })` for handoffs.
- Whether `$.agent.spawn`'s `cwd` sets a Claude worker's Bash cwd (moot if the next item holds, since the sandbox wrapper sets it).
- Whether the warden's `tool.call` may rewrite a Claude worker's Bash input into the sandbox wrapper, and whether `tool.call` runs before or after `tool.check`. If the rewrite comes first, `tool.check` sees the wrapped form and looks up the original in fleetd; if it comes after, the rewrite must not change what was approved. If no rewrite is possible, Claude worker types need another sandbox route before they get Bash.
- Whether `--tools ""` leaves intact the pool worker `tools` lists draw from.

Local worker items, verified at the start of §16 step 2:

- That `--plugin-dir` plugins load and their hooks fire under `--bare`, and that no installed plugin's hook or settings hook runs in the worker process.
- That `claude -p --resume <session id>` with the full launch line continues the same session rather than a copy, and accepts the pending stream-json turn on stdin.
- That a gate `allow` overrides the engine's `ask` in `-p --permission-mode dontAsk` as it did in the hub, and that `dontAsk` never blocks a headless process.
- That `ANTHROPIC_CUSTOM_HEADERS` reaches llama-router, and that `CLAUDE_CODE_MAX_CONTEXT_TOKENS` is what compaction keys on.
- That each Qwen model's tool calling works through llama.cpp's Anthropic handler with the engine's requests as sent (beta headers, `cache_control` blocks, thinking parameters, `tool_choice`), and what the engine does with a `count_tokens` answer from it.
- That stream-json carries full `tool_use` inputs and tool results, and the per-turn usage fields fleetd needs for the token budget.
- The sandbox network route: that bubblewrap's `--unshare-net` leaves loopback up, and the forwarder from `127.0.0.1:11434` inside to llama-router's Unix socket; or `pasta` as the alternative.
- Hub isolation: whether `--setting-sources ""` with `--strict-mcp-config` keeps installed plugins, settings hooks and MCP servers out of the hub while OAuth keeps working, and whether built-in plugins (the spike hub ran `cc-plugin-agents-md` and `cc-plugin-diff`) need excluding too.
- Whether `--settings` `env` reaches the background session's environment early enough for `CLAUDE_CODE_*` variables read at startup, and is restored by a bare `--resume`.
- `$.prompt.submit` in the chat session while a turn is running or while the user has typed but not sent a prompt: queued, refused or interleaved. Digest delivery depends on it.
- That `claude stop` then a bare `--resume` is clean for a hub whose heartbeat stopped while the session was still running.
- The usage fields on `$.model.complete` results and `turn.complete`.
- `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` behaviour, and the variable that drops the Claude Code marker (`CLAUDE_CODE_ATTRIBUTION_HEADER` and `CLAUDE_CODE_SIMPLE` are the nearest candidates in this build).

Outside this repo: llama-router's session correlation and KV-cache save and restore across swaps, keyed on `X-Conversation-Id`, being designed on the router side; and passing llama.cpp's `timings` through, or keeping them per conversation, for active time (§4).

## 16. Implementation order

Each step ends with something runnable and tested before the next starts.

1. **fleetd core**: config loading (`endpoints.json`, `agents/*.json`, `loops.json`, `merge.json`, `policy.json`), endpoint discovery and monitors, SQLite schema (tasks, attempts, deps, tool calls, hub events with claim state, asks, approvals and grants, attachments, observations, usage), task DAG and state machine including the judge gates, socket API with all four request groups (client, hub, worker, gate), claim protocol, protocol version, attachment liveness, daemon lock, tail client. Fake-endpoint tests.
2. **local workers and git: fleetd launcher, mod worker role and mod-warden worker mode, together**, since a worker process runs nothing without the gate. First verify the §15 local worker items. fleetd: the bubblewrap line and the forwarder, the `claude -p` launch line with the per-type `--system-prompt-file` (stable prefix first), `--tools` and `--mcp-config`, `X-Conversation-Id` per attempt, stream-json reader (tool calls into the log, usage, `result`), stdin turns for the first prompt, resume after a park and the handoff request, `--resume` after a fleetd restart, gate commits and attempt snapshots, merge and land runner with recovery, loop detection on write-tree hashes, active-time accounting from endpoint timings, scheduler with swap grace, per-model limits and observations. Mod worker role: `attach`, the four `fleet_*` worker tools, `tool.describe`. Warden worker mode: `worker_policy` by task from `userConfig`, asks and approval records, `record_call` and the stop-on-streak deny, Bash policy, `.catch` fail-closed, `claude plugin test` coverage. Ends with one local task through tests ⇄ judge-tests stubbed by a fixed verdict.
3. **mod hub role and mod-warden hub mode**. First re-check the §13 facts on the installed version, then verify the remaining §15 engine items. Hub: launch flags and isolation, attach and heartbeat, tail reader with claim and poll fallback, Anthropic executor (router calls with the decision schema, judge spawns, Claude worker spawns, resume by message), mod-registered `fleet_*` tools, usage reporting and pacing, spawn and `agentId` registration, `session.receive` consumer. Warden: `agentId` lookup with registration wait, `Agent` and `SendMessage` rules, engine-origin worker deny, Bash wrapper rewrite, pacing delay.
4. **mod, client role**: allowlist guard, `prompt.compose` and `tool.describe`, `fleet_*` tools, attach with cwd, detach, re-attach on `/clear`, `session.compact` hook, wake polling and digest handling.
5. **UI**: band, `/fleet` pane and task detail, commands (approve with scope, deny, grants, land and retry among them), toasts.
6. **Launchers**: fleetd systemd unit and in-mod fallback, release copy for the production hub, hub launch with the stored id, resume, upgrade as a fresh hub, `config.example/`.
7. **End to end**: one real feature through the phase pipeline on a scratch repo, then the first real task.
