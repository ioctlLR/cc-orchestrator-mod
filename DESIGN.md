# Fleet orchestrator mod — design

Living document. Design settled 2026-10-09; spike done the same day (SPIKE.md); first and second design reviews folded in 2026-10-09; local workers moved from a hand-built loop to `claude -p` processes on 2026-10-09; third review and the wire-hook spike (SPIKE.md §6) folded in 2026-10-10, which dropped `--bare`, autocompaction and SIGTERM-first stops. Review findings not yet ruled on are in REVIEW-2026-10-10.md.

## 1. Goal and principles

A Claude Code mod that turns an interactive session into a delegating orchestrator over a fleet of agents, some on Anthropic models, some on local models behind an OpenAI-compatible endpoint.

- The chat session discusses and assigns. It does not do the work. A tool allowlist on the chat session enforces this.
- Every agent gets only the tools, MCP servers and skills its type declares. The hub's main loop has no role, so it gets no tools.
- Approvals are human-only. No model, chat or router, can answer a permission ask.
- Only the chat session is long-lived from the user's point of view. Workers are one task attempt each. Router and judge are stateless over the task store. The hub is long-lived but its own model loop never runs.
- Every worker runs inside a Claude Code engine: Claude workers as hub subagents, local workers as `claude -p` processes pointed at the local endpoint. Nothing in the fleet runs a model loop of its own.
- The sandbox is the control; permission asks are for true gates. A local worker inside bubblewrap cannot reach the user's files, credentials, network or git refs, so almost every call is allowed by construction and the user is asked only about what reaches past the sandbox: landing, anything a `network` type does, and whatever a type's owner marks grey. Read-only hub agents run in bypass mode.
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
                   stdin/stdout        │              │ /router /status /v1/models, and each
                   stream-json         │              │ instance's /props /slots (monitoring only)
                                       ▼              ▼
 local worker processes, one per attempt, each inside bwrap          localhost:11434/v1 (llama-router)
 ┌─────────────────────────────────────────────────────┐  /v1/messages   Anthropic Messages API and
 │ claude -p, cwd = worktree, ANTHROPIC_BASE_URL        │───────────────► OpenAI-compatible, a resident
 │  fleet mod (worker role): fleet_* worker tools      │  X-Conversation-Id   set of models across GPUs,
 │  fleet-warden plugin: tool.check policy               │                 swaps on request; + future endpoints
 └─────────────────────────────────────────────────────┘
 phase 2: a cloud messaging platform bot (Discord, Telegram or another) = another fleetd client (digests out, answers and approvals in, owner-only)
```

- **fleetd** is global: one per user, daemonized, outlives mod reloads and sessions. It owns the SQLite store, the scheduler, the local worker processes, the pending-asks queue, the hub's lifecycle, every git write (gate commits, attempt snapshots, merge, land) and the bubblewrap sandbox. It never calls a model: completions go from worker processes to the endpoint, and fleetd only reads the endpoint's status routes.
- **local workers** are `claude -p` processes that fleetd launches, one per attempt, with `ANTHROPIC_BASE_URL` pointing at the endpoint and a filler `ANTHROPIC_API_KEY`. Not `--bare`: on 2.1.296 `--bare` disables every hook, the wire hooks a host registers over stdin and the hooks of `--plugin-dir` plugins alike (SPIKE.md §6), and the worker needs both. Isolation comes instead from an empty per-attempt `CLAUDE_CONFIG_DIR` (so no OAuth and the filler key is the credential), `--setting-sources ""` and `--strict-mcp-config` (no user settings, installed plugins or MCP servers; verified) and the sandbox's tmpfs home. Each runs inside bubblewrap with cwd set to the worktree, loads the mod in `worker` role and the warden from `--plugin-dir`, speaks stream-json on stdin and stdout to fleetd, and registers a wire `PreToolUse` hook with fleetd as the host (§6). The engine supplies the built-in tools, the permission path and session persistence; compaction is denied (§7); llama-router supplies the Anthropic Messages API (`/v1/messages` and `count_tokens`, verified 2026-10-09). Measured on 2.1.296: the §11a line's prefix is 63 tokens above the `--bare` equivalent, the built-in plugins' and engine's sections being stripped by environment variables and two settings. The launch line is in §11a.
- **hub** is a Claude Code background session, launched by fleetd from a trusted directory with the one launch line in §11a, whose only job is to host the mod in `hub` role, because the session credential never leaves the engine. Its main loop is never prompted; all Anthropic work runs from `session.start` via `$.agent.spawn` and `$.model.complete`. Verified (SPIKE.md §1): it starts idle with no prompt, `session.start` fires at once, timers and a spawned child keep running, `$.agent.spawn` works from a timer. It survives chat sessions and fleetd restarts, is listed by `claude agents --json`, and can be opened with `claude attach <id>`. Resume, restart and upgrade are in §11a. `--plugin-dir` folders are watched, so the mod hot-reloads there. A reload kills the tail and any in-flight call, so the production hub loads a pinned release copy (`~/.local/share/fleet/<version>/mod` and `.../mod-warden`), and only a dev hub (`fleet-hub-dev`, against its own fleetd socket) loads the repo folders. `--model haiku` only makes an accidental main-loop turn cheap; every agent type names its own model. The main loop has no tools and every delivery addressed to it is consumed (§6, Hub main loop), so an accidental turn can do nothing. The hub is isolated from the user's own setup: no user, project or local settings, no installed plugins, no MCP servers beyond the mod's own (§11a). The spike hub ran the hooks of the user's installed plugins, which this rules out.
- **fleet-warden** is a second, tiny plugin loaded beside the mod in every engine process that runs fleet work: the hub and every local worker. The engine skips a plugin's own hooks on everything its own code raised, including every call in the loop of a worker it spawned, but another plugin's hooks run on those calls with `next.origin.plugin` naming the mod. So the mod acts and the warden judges: the warden's `tool.check` is the one permission policy for fleet-spawned Claude workers in the hub and for the model's calls in a local worker process, where `userConfig.task` names the task. It has its own `userConfig.socket` and its own request group to fleetd (§11).
- **chat sessions** are thin clients. Several may attach; none is special. A chat mod attaches with its `$.session.id()` and cwd, and re-attaches whenever that id changes (`/clear` and `/new` fire `session.end` with `reason: 'clear'` and no `session.start` after it, so the mod re-reads the id on the next `turn.start`). fleetd maps the cwd to a project (its repo root, or none). A chat can create and see tasks in any project (chat scope is global). Wakes are pulled, not pushed: the chat mod polls fleetd (§11). A project's digests go to the newest live chat attached in that project, else to the newest live chat anywhere, and are held while no chat is live. An attachment is live while it polls; one that misses `policy.json`'s number of poll intervals expires, and `session.end` detaches cleanly.
- **Why these processes.** The hub holds what only an engine with the Anthropic credential has: `$.agent.spawn`, `$.model.complete`, the built-in tools and the subagent loop. A local worker is an engine too, so it gets the built-in tools, the permission path, compaction and session persistence for free, and no credential question arises because its empty config dir leaves only the filler key. fleetd holds what no engine process can: listen on a socket (nothing in `$` accepts a connection), keep real storage (`$.store` 4 MiB, `$.fs` 4 MiB per file, no append), keep a worker process or a git operation running through a mod reload or a hub respawn, and schedule across all of them. Routing and judgement live in the hub because they are Anthropic model calls.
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
| local workers | per agent type | one task attempt | project | `claude -p` process launched by fleetd, cwd `<worktree>`, in bubblewrap, `--permission-mode dontAsk` plus hook allow |
| Claude workers | per agent type | one task attempt | project | hub subagent, `cwd: <worktree>`, `permissionMode: dontAsk` |

Read-only hub agents (router, judges, Fable) run with `permissionMode: bypassPermissions` in their `AgentSpec` (pending the §15 check that the spec accepts it), since nothing they hold can do harm and no prompt may ever reach a detached hub. The hub session itself is never launched in bypass.

An attempt is one worker's run of one task, and the word means nothing else in this document. `max_attempts` bounds failed attempts: a park (`needs-approval`, `needs-input`), a resume, and a replacement session continuing from a clean handoff (§7) do not use it up. A judge sending work back creates a new task node, not a new attempt.

Agent type sets the model. The attempt record carries the resolved `endpoint/model` it actually ran on, for audit and accounting, since steering to a `local_equivalent` or a type edit can change it between attempts; the task record's `model` is only an explicit override. The task may carry `judge: project | general`, which fixes the judge instead of letting the router choose one; the task is still routed.

The router routes, and answers only what it has authority over: facts in the task store (who got or will get what, a task's state, what is recorded for it). It makes no judgement calls. Tools for every role are in §10. Project judge: read-only tools scoped to the project. General judge: read-only tools, unscoped. Workers: per type (§6).

## 4. Task model

### Record

```
task {
  id, project, parent?, deps[]            -- DAG; deps must reach `done`
  kind: spec | tests | judge-tests | implement | review | fix | judge-phase | merge | land | custom
  agent_type, model?, judge?: project | general   -- model: explicit override only; the attempt records the resolved one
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

Defaults: 3 review/fix rounds, 2 attempts per task, 45 min of active time per local task. Active time is the time the endpoint spends serving the task's requests plus the task's own tool runs; queueing for a slot, swaps, holds (§5), and parking in `needs-approval` or `needs-input` do not count. fleetd measures it from the worker's stream-json: a request starts at the tool result or user turn it follows and ends at its `message_stop`, and the queueing inside that span is estimated from the instance's slot occupancy and the router's queue at the time (§5). It is a budget against runaway work, not billing, so that estimate is accurate enough; nothing depends on the router keeping per-conversation timings.

Triggers: rounds exhausted; tests still failing after attempts; worker self-reports; out-of-policy need; context budget hit without a clean handoff; active-time limit; loop detection (below).

### Loop detection

Local workers (fleetd reads the worker's stream-json output, which carries every `tool_use` block, every tool result and, with `--include-partial-messages`, the text as it streams):

- A call sequence (names + normalised inputs) of length 1 to k repeated r times in a row while the worktree's file-tree hash stays unchanged. fleetd recomputes the hash after every call that can change files, with `git write-tree` over a temporary index (incremental, respects `.gitignore`). This covers a single repeated call, an Edit/Write that changes nothing, and a test loop that fails the same way with no fix in between; re-running tests after a real edit is not a loop.
- Same tool error N times in a row.
- Thinking or output run past 16k tokens with n-gram repetition above a threshold.
- No new artifact or diff over X minutes of active time (backstop).

On trigger: the stop sequence below, then mark the attempt failed with the trigger and let the scheduler decide retry or escalate.

**Stop sequence** for a local worker, used by loop detection, `/fleet stop` and `/fleet pause` (§9) and the context threshold (§7). A kill without a handoff leaves the next attempt nothing, so the order is: ask for the handoff, let the turn end, then kill.

1. At a tool boundary: fleetd writes the handoff turn to stdin with `priority: "now"`, which cancels the in-flight turn at its next tool boundary and runs the handoff request as its own turn (SPIKE.md §6; a stdin message without a priority merges into the running turn and silently drops its remaining tool calls, so every turn fleetd writes carries one). The worker's pre-tool check also denies the pending call with a reason saying to hand off now, with `fleet_handoff` the one call still allowed.
2. Mid-generation, with no tool boundary coming (runaway output under loop detection): the `interrupt` control request on stdin ends the turn; the process and session survive, and the handoff turn follows. It costs one extra turn, since the model first answers an injected rejection notice, so it is not the default.
3. Last resort, after N ignored denies or a dead stdin: `SIGTERM`, then `SIGKILL`, with the handoff built from the stream-json transcript fleetd kept (§7).

Both kinds get the error streak. For a local worker fleetd counts it from the stream-json transcript, denies included; for a Claude worker from the warden's `record_call` stream. Anthropic models rarely repeat themselves, but they do retry a denied or failing command in variants. On trigger every further call for that task is denied with a reason telling the worker to stop and hand off, and the attempt fails with the trigger when the turn ends (the stream-json `result` for a local worker, `turn.complete` for a Claude worker). Beyond that, Claude workers rely on `maxTurns`, the token budget and the engine's own compaction, since their stream is not visible to fleetd.

Thresholds: sequences up to k = 4 calls repeated r = 3 times (starting values, to tune), error streak 4, 10 min of active time with no new diff or artifact; all of them and the n-gram window live in `loops.json`.

## 5. Scheduler

Endpoints are the unit of capacity. Each endpoint has models, a live monitor, and whatever it publishes about what can be resident at once; config supplies only what the endpoint does not.

- **llama-router** (`localhost:11434`): a semi-custom front-end over llama.cpp, not Ollama and not llama-swap, which runs one llama-server instance per resident model on its own port and routes by model name. Three views, all monitoring only:
  - `/router`: topology and residency. Which models are resident and on which port (`instances`), the GPUs and their state (`gpu_status`, where `loading` is a swap in progress), and which models may be resident where. fleetd reads the outcome and never the policy: today the allocation is a fixed model-to-GPU map with a per-GPU model count, and the router is moving to dynamic, resource-based allocation, which changes nothing about what fleetd can see loaded, only how the router decides it. GPU 1 is the iGPU. Polled slowly and before every launch decision.
  - `/status`: the live view, per instance: slot occupancy and phase, and the queue depth per model. The shape is the router's to settle (§15); fleetd needs only "is this instance's slot busy or idle" and "how long is the queue for this model". No per-conversation reporting is required.
  - each instance's own `/props` and `/slots` on its port, for `n_ctx` and `total_slots` of that model.
  `/v1/models` lists the models. `/api/version`, `/api/tags` and `/api/show` work; `/api/chat`, `/api/generate` and `/api/ps` do not. Swapping, eviction and queuing are the router's; a load/unload endpoint exists but fleetd never calls it. llama-router also owns KV-cache handling across swaps, keyed on the conversation id below.
- **Resident set, not one model.** As many models can be loaded as the router's allocation allows, and two models that may sit on different GPUs run side by side with no swap. A swap is needed only when every GPU the target model may use holds another model with live demand, and that is the only case the holds below are for. The scheduler groups ready work by what has to share a GPU, not by model.
- **Conversation id**: every worker session fleetd runs against a non-Anthropic endpoint, local or a cloud API, gets its own unique opaque id, sent as `X-Conversation-Id` on each request through `ANTHROPIC_CUSTOM_HEADERS` in the process environment. The router uses it for its KV cache across swaps and it is the correlation for debugging; fleetd does not depend on the router reporting anything per conversation. A replacement or a new attempt is a new id. Anthropic agents run in the hub on the engine's own client, which has its own logic for this.
- **Swaps are fleetd's to sequence, through holds.** llama-router swaps when a request for another model arrives, so fleetd controls swaps by controlling which model is demanded. A worker's engine loop cannot be paused, but it can be held at two points that cost no model turn: between turns, fleetd simply withholds the next stdin turn (parked workers are this case); within a turn, at the next tool boundary, the worker's pre-tool check (the wire `PreToolUse` hook fleetd answers, or the warden's `tool.check`, §6) does not answer until fleetd says `go`. The model is then waiting on a tool result with no request in flight. To move from model A to B on a GPU they must share, fleetd marks every running A attempt `hold` and launches B's work at once: each A worker makes at most one more request, the one already in flight or queued, and is held at the boundary after it, so B waits a bounded, structural amount and no grace timer is needed. Release clears `hold` and the pending checks return; A's next request swaps back, and B's workers are held under the same rule. Hold time is excluded from active time. A task cancelled while held gets a deny with a stop reason instead of `go`. A worker streaming a long response cannot be held until it reaches a boundary, which is the only slack in the sequence. With the hold at the pre-tool check the held call runs after release, so the worker is fully frozen during the swap-out; holding after the tool instead would let a long test run overlap the other model's GPU time, a per-tool refinement for later if swap-backs idle the GPU. The router's own queue order does not matter under holds, since fleetd controls which model is demanded. The model with the most ready work (then priority) goes next; phases still tend to batch by model.
- **KV cache across swaps** is the router's. It saves the one or two current slots on a swap and restores them on return; older conversations re-prefill. So on a swap back fleetd prefers the most recently active conversations of that model, and keeps concurrent attempts per model near the saved-slot count.
- **Paused**: `/fleet pause` (§9) marks every local attempt `hold` and stops launches, so the GPU frees at the next boundaries; `/fleet resume` clears it. `/fleet stop` is a pause followed by the stop sequence (§4) on every local worker, so a reboot loses nothing and `/fleet resume` starts replacements from the handoffs. The hub needs no GPU and keeps running.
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

Constraints that shape this: `$.http.fetch` times out at 30 s and a plugin hook has a 10 s budget, which pauses while a `$.*` call is in flight, so a long poll inside a hook spends almost none of it. A wire hook registered over stdin has instead a declared `timeout` in seconds that the engine honours; the largest safe literal is `2147483` (24.85 days), an omitted or zero value means 600 s, and a miss fails closed as one denied call (SPIKE.md §6). Nothing in the mod blocks on a human: a worker that needs one parks between turns, where no hook is running. Facts verified in the spikes (SPIKE.md §2, §6): a plugin's own hooks never see its own calls or its spawned workers' loops, so the warden plugin judges them in the hub; a hook `allow`, plugin or wire, overrides an engine `ask` or a `dontAsk` deny, so no dialog ever opens for an approved call and no `--add-dir` is needed; a hook `deny` overrides a settings allow rule; a plugin's `tool.call` wraps `tool.check`, so a hold or a rewrite before `next()` precedes the check and anything after `next()` follows execution; `$.agent.spawn` and `$.session.send` are `Agent` and `SendMessage` tool calls underneath and pass through the same warden.

**Two policy points for a local worker, one to choose (REVIEW-2026-10-10.md).** Both fire in a non-bare worker and both can hold: the wire `PreToolUse` hook, where fleetd is the host and answers each `hook_callback` over stdin with allow or deny after as long a wait as it likes, no plugin and no socket involved; or the warden plugin's `tool.check`, which fetches `worker_policy` from fleetd over the socket and long-polls `hold_wait` while held. The text below says "the worker's pre-tool check" where either serves.

- **Who the warden is judging.** In a local worker process every model-originated call is the task's, and the process is the correlation: the wire hook's `hook_callback` arrives on the pipe fleetd already reads, or, with the plugin as the policy point, the warden's `userConfig.task` is set and it asks fleetd for the policy with `worker_policy { task, tool, input }`. Either way the sandbox has already confined the call, so the check's work is the hold, the grey zone, matching an approved call and the streak stop; the audit trail for a local worker is the stream-json transcript itself. In the hub, `next.origin.plugin === 'fleet'` with `agentId` set is a fleet-spawned Claude worker's own call, looked up by `agentId`; with `agentId` absent it is the mod's own `Agent` or `SendMessage` call (spawn or resume), allowed only against a pending registration. A call with `agentId` set and any other origin comes from a worker the hub's main loop spawned through the Agent tool (SPIKE.md §1, test 5); nothing legitimate does that, so the warden denies it. Any other call is the chat's model and gets the engine's verdict beneath, tightened by the chat guard; the hub's main loop has no tools (Hub main loop, below).
- **Dispatch is claimed.** Events reach the hub over the tail and, while the tail is down, the `poll_work` fallback, so one event can arrive twice. Before running one, the mod sends `claim { event_id }`; fleetd answers ok exactly once per event, and the mod drops the event otherwise. A delivered but unclaimed event is re-sent after a reconnect; a claimed one never is. A claimed `anthropic_call` or `resume` whose result never arrives (hot reload, hub respawn) is failed by fleetd when the hub re-attaches. Local workers need none of this: their turns arrive on stdin and their output on stdout, with the process as the correlation.
- **Correlating a worker's call** uses `agentId`. Before spawning, the mod registers the pending spawn with fleetd (`register_spawn`); the warden's allow of the matching `Agent` call marks it allowed and awaiting an id; `$.agent.spawn` resolves with the `agentId`, and the mod registers `agentId → task` (`register_agent`). The worker's loop starts at once, so its first call can reach the warden before that registration: fleetd holds a lookup for an unknown `agentId` for up to 2 s while any spawn is awaiting its id, and answers no-task (deny) at once when none is.
- **Policy per agent type**, evaluated in the warden's `tool.check`: `allow` for file tools whose resolved real path is inside the task's worktree and for Bash matching the type's command-prefix allowlist; `deny` for out-of-policy, including file-tool writes to `<worktree>/.git`; `needs-human` for the grey zone. For a local worker the sandbox already confines paths (Sandbox, below), so the path check there is a second line and a clearer error. `Agent` and `SendMessage` are allowed only for the hub mod's own calls (`agentId` absent) that match a pending spawn or send in fleetd, and `Agent` only for `fleet:*` types; a worker gets neither (a Claude worker by `agentId`, a local worker by not having them in `--tools`). The warden reports every worker call and its verdict to fleetd (`record_call`) for the audit trail and the error streak (§4).
- **Grey zone**, both kinds: an engine's loop cannot be paused, and a warden deny reaches the model as a tool error (verified). Workers run `permissionMode: dontAsk` so nothing can reach a dialog in a headless process. For what policy marks needs-human, the warden creates the ask (`create_ask`) and the deny reason tells the worker to end its turn with `awaiting-approval`; fleetd sees the turn end (the stream-json `result` for a local worker, `turn_complete` from the hub for a Claude worker), the task parks in `needs-approval`, and approval resumes the worker with a message: the next user turn on the local worker's stdin (`--input-format stream-json`, the process stays alive while parked), or `$.session.send({ to: { agentId } })` for a Claude worker. On approval fleetd records `{ task, tool, normalised input, expires }` and the warden allows one matching call; the resume message quotes the approved call and tells the worker to retry it verbatim. A retry that does not match goes through policy again and may raise a second ask. Denial on answer or timeout is delivered the same way as a message saying so.
- **Approval scope.** Whoever approves picks the scope: once (that call), task (the command prefix, for the rest of the task) or type (the prefix joins the agent type's allowlist as a grant in fleetd's store, for every task of that type until revoked with `/fleet revoke`). Without it a worker that runs the same grey-zone command repeatedly raises the same ask repeatedly.
- **Resume fallback.** A parked local worker whose process is gone (fleetd restart, crash) is resumed as the same session with `claude -p --resume <session id>` and the pending message, the session being persisted under its `CLAUDE_CONFIG_DIR`. If that fails, or a finished Claude worker cannot be resumed by `agentId` (§15), fleetd starts a new attempt from the handoff with the approval or answer already recorded; the parked attempt did not fail, so `max_attempts` is unchanged (§3).
- Workers never get `AskUserQuestion` or `ExitPlanMode`: Claude workers list them in `disallowedTools`, local workers get only the type's `--tools`. `fleet_ask` replaces them: it records the question and returns text telling the worker to end its turn with `awaiting-input`; the task parks in `needs-input` when the turn ends, and the answer resumes the worker by message, as in the grey zone.
- **Sandbox**: a command-prefix allowlist cannot confine a worker that can write files, since a test runner runs whatever the worker wrote, so a local worker's whole `claude -p` process runs inside bubblewrap, and its file tools and Bash are confined by the mounts rather than by checks. Mounts: the worktree read-write, as cwd; the repo's git dir read-only, so `status`, `diff`, `log` and `show` work and nothing can move a ref (verified, SPIKE.md §5); the `claude` binary, Node and the two pinned plugin dirs read-only; `$HOME` a tmpfs with only the toolchain dirs the type declares (`home_binds`, read-only unless marked writable) bound in, so credentials under `~/.claude`, `~/.ssh` and `~/.config` are out of reach; the attempt's `CLAUDE_CONFIG_DIR` and the task's artifact dir writable; fleetd's socket bound in for the warden and the worker tools; a private `/tmp`; the rest of the filesystem read-only. Network is unshared (`--unshare-net`, loopback only). The endpoint is reached over a Unix socket that llama-router also listens on, bound into the sandbox and bridged to `127.0.0.1:11434` inside the namespace by a small forwarder the sandbox starts before `exec`ing `claude`, so `ANTHROPIC_BASE_URL` is unchanged and a Bash command inside can reach the endpoint and nothing else; a type that declares `network` runs without `--unshare-net` (§15 verifies the forwarder route). fleetd builds the bubblewrap line, since it knows the worktree, the mounts and the type's flags. For a Claude worker, which runs in the hub, the warden's `tool.call` rewrites the model's Bash command into a bubblewrap wrapper with the same mounts and the worktree as cwd; whether it may, and the order of that rewrite against `tool.check`, are open (§15), and until settled Claude worker types do not get Bash. The merge script's test run uses the same wrapper over the integration worktree.
- **Bash policy**, on top of the sandbox, checks the command: the type's command-prefix allowlist; `cd` denied; `git config`, `git commit`, `git update-ref`, `git branch -f|-D`, `git push` and `git remote` denied with a reason (the read-only mount is the real control; the reason tells the worker that fleetd commits); any absolute or `..` path must resolve inside the worktree. A global `diagnostics` prefix set (`rocm-smi`, `nvidia-smi`, `df`, `free`, `ps`, `uptime`) is available to types that declare it, outside project scope; it needs the device nodes bound in. The warden's `allow` means the engine's compound-command prompt never fires.
- Read-only types (judges, Fable, the router when it needs tools) get Read, Grep, Glob with path checks and no Bash. Git comes from the mod: `fleet_git_log`, `fleet_git_diff`, `fleet_git_show` and `fleet_git_status`, registered by the hub mod and executed by fleetd, which owns every git operation, knows `GIT_DIR` and `GIT_WORK_TREE` from its records, bounds the output and refuses paths outside the project. The diagnostics set, if declared, is the one Bash a read-only type may have.
- MCP: a local worker gets the type's servers with `--mcp-config <file> --strict-mcp-config`, written by fleetd per type; a Claude worker gets the servers listed in the mod's manifest. In both the warden's `tool.check` sees MCP tools as ordinary calls and checks them against the type's `server:tool` allowlist.
- Skills: `AgentSpec.skills` for Claude workers; for local workers fleetd writes the skill markdown into the `--system-prompt-file` from the config skills dir.
- **Who answers.** A permission ask (`needs-approval`) is answered only by a human: the pane or `/fleet approve|deny`, and in phase 2 a messaging-platform bot restricted to the owner's user id. Asks only ever come from local workers, which park between turns on stdin, so no hook is running and no framework budget is spent while a human is away; the ask timeout in `policy.json` is a product choice, not a constraint. A worker's question (`fleet_ask`) climbs router → judge → Fable → user. The router answers only facts it has authority over (what the task store records); anything needing judgement goes to the project judge, which answers it, marks it user-only and skips Fable, or passes it to Fable; Fable answers or passes it to the user. The user answers through an attached chat (the chat model's `fleet_answer`, the pane or `/fleet answer`). Timeouts for both kinds are in `policy.json`; on timeout a permission ask is denied and escalated, and a question escalates.
- **SendMessage guard.** The built-in SendMessage tool stays available because the engine's own subagent plumbing uses it, so misuse is caught at the event instead: a `session.send` hook in both roles refuses every model-originated send (`e.origin.kind: 'model'`) from the chat session or the hub's main loop, answering `{ isDelivered: false, reason }`. It cannot see a worker loop's sends, since the mod's own hooks are skipped there (SPIKE.md §2); the warden covers those by denying `SendMessage` and `Agent` to every call with `agentId` set. Plugin-originated sends (the mod's worker resumes) pass, and the warden still checks them against fleetd's pending sends.
- **Hiding fleet types.** `agent.offer` answers `{ isOffered: false }` for every `fleet:*` type in both roles, so no model can spawn a fleet agent through the Agent tool; only the hub mod's `$.agent.spawn` does. In the hub it only matters for the main loop; worker loops have no Agent tool.
- **Hub main loop.** It has no role and gets no tools. The hub is launched with `--tools ""` if that leaves intact the pool `$.tool.call` and worker `tools` lists draw from (§15); otherwise a hub-role `tool.call` guard denies every model-originated call without an `agentId`. The hub's `session.receive` consumes every delivery addressed to the main loop (`agentId` absent), since any local session can send to it. A delivery addressed to a worker passes only when fleetd holds a matching pending send (`register_send`), and is consumed otherwise.

### Minimal context for local workers

Local models are smaller and slower, so a worker starts with the least context that lets it do the task:

- `--system-prompt-file <file>` with the isolation flags, the six `CLAUDE_CODE_DISABLE_*` variables and the two settings of §11a leaves an engine prefix 63 tokens above `--bare`'s (measured 2026-10-10 on 2.1.296) under fleetd's own prompt, which has the stable parts first so tasks of one type share a cached prefix: role, then the skill text the type declares. The task spec and acceptance, the worktree path and the handoff note if any go in the first user turn. No CLAUDE.md, no environment block, no git instructions, no background-task section, no installed plugins or MCP servers, no bundled skills.
- Tools are the type's few only (`--tools`), and the worker mod's `tool.describe` shortens the built-in descriptions, which are long and Claude-tuned.
- No preloaded transcript.
- `CLAUDE_CODE_MAX_CONTEXT_TOKENS` is the model's context from discovery, so the engine compacts at the right point. Reasoning effort per model comes from `quirks` and is applied on the router side (A3B only accepts `high`); `--effort` is passed as well where the model honours it.

Claude workers in the hub get the equivalent: `AgentSpec.prompt` replaces the system prompt whole, `omitClaudeMd: true`, a short `tools` list, and the hub session launched with `--exclude-dynamic-system-prompt-sections` and the environment in §11a. Since workers' prompts are replaced whole and the main loop never runs, the variables that matter are `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` (sized to the fleet), `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` and the one that drops the Claude Code marker, still unidentified (§15). `CLAUDE_CODE_DISABLE_CLAUDE_MDS`, `CLAUDE_CODE_DISABLE_BUNDLED_SKILLS` and `CLAUDE_CODE_DISABLE_AUTO_MEMORY` are set for safety and not verified.

## 7. Context management

- **Local workers never compact.** The worker mod's `session.compact` hook denies autocompaction, which on a local model would cost a full re-read of the context to produce a summary and lose detail the worker chose nothing about. Instead fleetd watches the endpoint's own usage numbers turn by turn in stream-json and, at `policy.json`'s handoff threshold (about 2500 tokens of context remaining to start), writes a handoff turn with `priority: "now"` (§4, Stop sequence) asking for `fleet_handoff` within the handoff word budget (about 1000 words to start) and a stop. When the turn ends fleetd kills the process and launches a replacement session, a new conversation id, whose first user turn carries the task and the handoff. The replacement is a continuation, not a failed attempt (§3). A turn that overruns anyway gets a context error from the endpoint, the `result` carries it, and the same replacement path starts from the handoff fleetd builds from the transcript. `--max-turns` and the active-time limit still bound the work.
- **Oversized tool results never enter the context.** The worker mod's `tool.call` hook runs the tool with `next()`, then measures the result against the remaining context minus the handoff reserve. One that would overflow goes to fleetd as an artifact and the model receives a short stub saying the result was saved and a handoff is due; fleetd then runs the handoff and replacement above, and the replacement's first turn carries the saved result, summarised or by path. The size cap is a `policy.json` knob.
- **Claude workers** rely on the engine's compaction, `maxTurns` and the token budget, since their context fraction is not observable from the hub.
- **Router** has no transcript to compact: every decision is one call whose input is assembled from the task store to a fixed budget (`router.input_tokens`, default 8k). What goes in, in order of priority: the task record, its parent chain as one-line summaries, sibling states, the latest handoff or report, the fleet-wide summary (counts per state, endpoint state), and only then any excerpt. Anything larger than its share of the budget (a long review history, a big merge report) reaches the router as a summary produced by a summarisation task on Flash-Next or Haiku, with a pointer to the full artifact. A tool-less decision returns the action list in §10. When a decision needs tools (reading a report, listing a worktree), the router runs as a short `$.agent.spawn` with the router tools (§10); that run is one-shot, its transcript is discarded, and its conclusion is written back into the task record so the next call starts from the record, never from the run.
- **Judge** carries nothing between calls either. A judge call gets diff, tests, spec and review history, compacted to a size budget by Flash-Next summarisation when needed, and ends with `fleet_verdict` or, for a question, `fleet_answer` or `fleet_escalate`.
- **Chat** gets one batched digest turn via `$.prompt.submit` per wake. The router composes digests (Haiku, short). Full artifacts stay in the store; `fleet_result` pulls detail.
- **Chat compaction** is the one long-lived context. The chat mod hooks `session.compact` and adds instructions to keep open task ids, pending asks and the project list, and re-injects a fresh fleet summary from fleetd after the compaction so nothing about the fleet depends on the summary's accuracy.
- **Handoffs a worker did not write** are still built: for a Claude worker from `$.session.messages({ agentId })` by the hub mod at `turn.complete`, for a local worker by fleetd from the stream-json transcript it kept, so a worker that stopped or was killed still leaves a usable note.
- **Hub** main context never grows: no prompts are sent to it and every delivery addressed to it is consumed.

## 8. Storage

- SQLite in fleetd (`node:sqlite`): tasks, attempts (with the resolved `endpoint/model`, their snapshot refs, handoffs, and for a local worker its engine session id and conversation id), tool-call log (from the stream-json transcript for local workers, `record_call` for hub agents), saved oversized tool results (§7), hub events with claim state, asks, approval records and type grants, attachments, artifacts index, endpoint observations, Anthropic usage per model and window, agent-type registry snapshot.
- Worktrees under `~/.cache/fleet/worktrees/<repo-id>/<root-task>`, plus one `<repo-id>/_integration` per repo (outside the main tree so git never sees them as untracked); artifacts and reports under `~/.cache/fleet/tasks/<task>/`; a local worker's `CLAUDE_CONFIG_DIR`, holding the engine's own session transcript, under `~/.cache/fleet/workers/<task>/<attempt>/`, kept until the pipeline is merged or cancelled. Attempt snapshots are refs under `refs/fleet/` in the repo, removed with their pipeline.
- Pinned release copies of the two plugins, for the production hub, under `~/.local/share/fleet/<version>/`.
- Config in `~/.config/fleet/` (§12); secrets in the mod's `userConfig` sensitive fields. Endpoint keys for remote endpoints reach fleetd from the hub mod's `options` at `attach`, held in memory only, never written by fleetd. The local endpoint needs none.
- The socket path is `userConfig` in both plugins, so the dev hub can point at its own fleetd. `$.store` holds only mod-local settings. `$.state` holds pane state.

## 9. UI (client role only)

- `AbovePrompt` band: `fleet: 3 running · 2 queued · 1 ask · llama-router: Flash-Next busy`.
- `/fleet` pane: task tree for the current project with state, agent type, model, attempt, age; global summary header; hotkeys for detail, answer, approve/deny (with scope), land, cancel, retry.
- Task detail pane: spec, state history, last tool calls, handoff, artifacts.
- Toasts for escalations and new asks. `$.ui.status` for fleetd connection state.
- Commands: `/fleet`, `/fleet status`, `/fleet answer <id> <text>`, `/fleet approve <ask> [once|task|type]`, `/fleet deny <ask>`, `/fleet grants`, `/fleet revoke <grant>`, `/fleet land <repo>`, `/fleet cancel <id>`, `/fleet retry <id>`, `/fleet endpoints`, `/fleet pause`, `/fleet resume`, `/fleet stop` (§5, Paused: free the GPU at the next boundaries, or hand off and kill every local worker before a reboot).

## 10. Mod tools

| Who | Tools | Where they run |
|---|---|---|
| chat | `fleet_assign`, `fleet_status`, `fleet_result`, `fleet_answer`, `fleet_cancel`, `fleet_retry` | client mod, over the socket |
| router | `fleet_assign`, `fleet_status`, `fleet_result`, `fleet_cancel`, `fleet_retry`, `fleet_escalate`, `fleet_answer` (facts it has authority over only); Read, Glob, Grep scoped to `~/.cache/fleet/tasks/` and the project's worktrees | hub mod-registered tools (`$.tool.register`), gated by the router type's policy |
| judges, Fable | read-only tools (§6), `fleet_git_log`, `fleet_git_diff`, `fleet_git_show`, `fleet_git_status` (executed by fleetd, no Bash); `fleet_verdict { decision: accept \| fix \| spec-revision \| escalate, notes }` at a gate; `fleet_answer` and `fleet_escalate` (to `fable` or `user`) for a question | hub mod-registered, run under `bypassPermissions` (§3) |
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
   - warden: `worker_policy { task | agentId, tool, input }` → `{ task, policy, worktree, approved, pacing_ms, hold }`, held up to 2 s for a pending `agentId` registration (§6); `hold_wait { task }` → `go | stop`, long-polled in chunks under the fetch limit while a task is held (§5), only if the warden is the worker's policy point; `match_spawn`, `match_send`; `create_ask { task, tool, input, reason }` → ask id; `record_call { agentId, tool, input, verdict }` for hub agents.
2. **Push, fleetd → hub**: the hub mod spawns a small tail client (`$.process.spawn(["node", "fleet-tail.js"])`) from `session.start` and reads events off its stdout for the session's life: `anthropic_call`, `resume`. The engine's own example shows a child kept for the session's life this way. The tail dies on a hot reload and is respawned; fleetd re-sends events not yet claimed, and never a claimed one (§6, Dispatch is claimed). A `$.clock.every` poll of `poll_work` is the fallback when the tail is down.
3. **Session to session**, for one thing only: resuming a parked Claude worker with `$.session.send({ to: { agentId } })`. Chat wakes are pulled over channel 1 and the hub already has a push channel, so nothing is sent between the chat and the hub. The send is a `SendMessage` tool call underneath, allowed by the warden only when it matches a pending send in fleetd, and passed by the hub's `session.receive` on the same match. Deliveries arrive wrapped in `<cross-session-message ...>` (SPIKE.md §4); the sender's `plugin` claim is not authenticated, so nothing is keyed on it.
4. **Process pipes, fleetd ⇄ local worker**: stream-json both ways. fleetd writes user turns (the first prompt, a resume after a park, a handoff request) to the worker's stdin, every one with a `priority` (`now` to cut in at the next tool boundary, `next` otherwise; a message without one merges into the running turn and drops its remaining tool calls, SPIKE.md §6), and reads every assistant message, tool use, tool result, usage and the final `result` from its stdout. On the same pipes fleetd is the host for the control protocol: it sends `initialize` with the wire `PreToolUse` hook registration and answers each `hook_callback`, and it sends `interrupt` when the stop sequence needs it (§4). The process is the correlation; nothing is claimed or matched.

**Messaging is mod-provided throughout.** No model in the fleet uses the built-in SendMessage or ListAgents for fleet traffic: the chat allowlist denies both, workers get `fleet_*` tools, and every message is a fleetd record. The hub mod uses `$.session.send` only to resume Claude workers, always by `agentId` from fleetd's records, never by display name; local workers are resumed on stdin. A send to a worker that is gone fails, and fleetd falls back to `--resume` or a new attempt from the handoff (§6, Resume fallback).

## 11a. How things get launched

| What | Launched by | Mechanism | Lifetime |
|---|---|---|---|
| fleetd | systemd user unit (`fleetd.service`), or the client mod on `session.start` when the socket is dead: `$.process.run(["setsid", "node", "fleetd.js", "--daemon"])`, the child detaching and the parent exiting at once | detached daemon; takes an exclusive `flock` on `~/.cache/fleet/fleetd.lock` before listening, so two chat sessions starting it at once get one daemon; `--daemon` redirects its stdio to its log, so `$.process.run` sees EOF | until stopped |
| hub session | fleetd, from a trusted directory, with the launch line below. It takes the id from the launch output (`backgrounded · <id> · ...`), falling back to the newest `claude agents --json` entry with that name, and uses only the stored id from then on. Health from the hub's socket heartbeat | Claude Code's own background-session manager, not a child of fleetd | On heartbeat loss: `claude stop <id>`, then a bare `claude --bg --resume <full uuid>`, which restores the saved flags. In-flight Claude workers die with it; their attempts are failed with a handoff from the tool-call log. A fleet upgrade stops and removes the old hub (`claude stop`, `claude rm`) and launches a fresh one with the new release paths, since a resume would restore the old ones. `claude respawn` is only for a Claude Code upgrade, where the paths do not change |
| router / judge call | hub mod, on an `anthropic_call` event it claimed | `$.model.complete` (tool-less) or `$.agent.spawn` of a `fleet:*` type with `background: true` | one call or one subagent run |
| Claude worker | hub mod, same | `register_spawn`, then `$.agent.spawn({ subagentType: "fleet:<type>", prompt, name, cwd: worktree })`; spawn resolves at once because the type is `background`, and the mod registers the `agentId`; result arrives on `turn.complete` by `agentId`; a parked worker is resumed by `$.session.send({ to: { agentId } })` | one task attempt |
| local worker | fleetd | a `claude -p` child inside bubblewrap with the launch line below, cwd the worktree, stream-json on its stdin and stdout, fleetd as the control-protocol host; `claude -p --resume <session id>` with the same line after a fleetd restart; a replacement session from the handoff at the context threshold (§7) | one task attempt, possibly several sessions |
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
CLAUDE_CODE_MAX_CONTEXT_TOKENS=<model n_ctx> CLAUDE_CONFIG_DIR=~/.cache/fleet/workers/<task>/<attempt>/<session> \
CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 CLAUDE_CODE_DISABLE_BUNDLED_SKILLS=1 \
CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 CLAUDE_CODE_DISABLE_CLAUDE_MDS=1 \
CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS=1 CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1 \
claude -p \
  --setting-sources "" \
  --model <model id as the endpoint lists it> \
  --system-prompt-file <built by fleetd from the type> \
  --tools <the type's tools> --permission-mode dontAsk --max-turns <budget> --effort <quirks> \
  --plugin-dir ~/.local/share/fleet/<version>/mod \
  --plugin-dir ~/.local/share/fleet/<version>/mod-warden \
  --mcp-config <type's servers, if any> --strict-mcp-config \
  --settings '{
    "attribution": false, "totalTokensReminder": "off",
    "pluginConfigs": {
      "fleet":      { "options": { "role": "worker", "socket": "<socket>", "task": "<task>", "attempt": <n> } },
      "fleet-warden": { "options": { "socket": "<socket>", "task": "<task>" } }
    }
  }' \
  --input-format stream-json --output-format stream-json --include-partial-messages --verbose
```

No `--bare`: it disables the wire hooks and the `--plugin-dir` plugins' hooks alike (SPIKE.md §6). The credential story is the empty per-session `CLAUDE_CONFIG_DIR`, so there is no OAuth to find and the filler `ANTHROPIC_API_KEY` is used (`apiKeySource: ANTHROPIC_API_KEY`, verified); `--setting-sources ""` and `--strict-mcp-config` keep the user's settings, installed plugins and MCP servers out (verified: only the two `--plugin-dir` plugins and the built-ins load, and only the `--tools` list is offered); the sandbox's tmpfs home covers the rest. The two extra `CLAUDE_CODE_DISABLE_*` variables and the `attribution` and `totalTokensReminder` settings strip the built-in plugins' and engine's remaining prompt sections: measured 2026-10-10 on 2.1.296 in a separate session, this line's prefix is 63 tokens above the `--bare` equivalent while keeping every hook. fleetd sends `initialize` with the `PreToolUse` registration (`timeout: 2147483`) as the first stdin frame. The model id must be one the endpoint's `/v1/models` lists; the engine logs `unrecognized_model` for any non-Anthropic name and proceeds when the endpoint serves it. After a fleetd restart the same line plus `--resume <session id>` continues a parked worker; a replacement session (§7) is the same line with a fresh `CLAUDE_CONFIG_DIR` and conversation id.

## 12. Config (`~/.config/fleet/`)

- `endpoints.json`: `{ name, base_url, api: openai | anthropic | ollama | claude-code, key_ref?, discovery: static | dynamic, models: [{ id, slots?, max_parallel, max_total, interleave_max_tokens, ctx_budget_fraction, speed_class, quality_class, roles[], quirks{}, token_weight? }] }`. `slots` only for an endpoint that does not publish its own; llama-router's residency and slot counts come from `/router` and each instance (§5). `claude-code` is the hub's engine, which fleetd never calls and which has no `base_url`; `anthropic` is reserved for endpoints that speak the Anthropic API directly. Discovery fills context length, max output, reasoning levels, tool support; config adds the rest. Live in v1 for the `claude-code` endpoint: `rate { rpm?, tpm? }`, `budget { windows: [{ span_s, weighted_tokens }], usd_per_day? }`, `pacing { base_ms, max_ms ≤ 5000 }`, per-model `token_weight`. Later-phase fields, reserved now: `access: key | oauth | free`, `refresh_s` for a dynamic model list.
- `agents/<type>.json`: `{ name, model: endpoint/id, system_prompt_file, tools[], bash_prefixes[], diagnostics?: true, network?: true, home_binds?: [{ path, writable? }], mcp: ["server:tool"], skills[], effort, budget, scope: project | global, local_equivalent?: <type> }`.
- `skills/<name>.md` for local workers.
- `loops.json`: detection thresholds. `merge.json`: per-repo test command, integration branch and land target branch.
- `policy.json`: ask timeouts per kind (permission, question), the aged-approval wake threshold, attachment expiry in missed poll intervals, the registration wait (2 s), the handoff threshold in tokens of context remaining (2500 to start), the handoff word budget (1000 to start), the oversized-tool-result cap (§7), and the stop sequence's ignored-deny count before `SIGTERM` (§4). The user expects to tune the handoff knobs after use.

Initial local characterization:

| Model | Role | Notes |
|---|---|---|
| Qwen3.6-35B-A3B | fast triage, cheap review | reasoning fixed `high` |
| Qwen3.8-Flash-Next | smartest local: review, tests, hard implement | ~2x speed of next |
| Qwen3.8-27B | implementer | ~1k tok/s prefill, ~40 tok/s decode, image input |
| Qwen3-Coder-Next | unused | slow, weak |

Context lengths come from discovery (`/v1/models` and each instance's `/props`), not from here.

## 12a. Repo layout and testing

```
cc-orchestrator-mod/
  DESIGN.md
  mod/                 the Claude Code mod (client, hub and worker roles): acts, never judges its own calls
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
- fleetd is tested with Node's test runner against an in-memory SQLite, a fake router that mimics `/v1/models`, `/router`, `/status`, per-instance `/props` and `/slots` and streaming `/v1/messages`, including residency changes and swap latency, and a fake `claude` that speaks stream-json on its pipes, so the launcher, the reader, parking and resume run without the engine or the GPU.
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

- `$.agent.spawn` / `$.model.complete` use the session's own Anthropic client; no per-agent endpoint. Hence a hub session owns Anthropic work, and local workers are separate `claude -p` processes with `ANTHROPIC_BASE_URL` set, launched by fleetd.
- `claude -p` against llama-router (checked 2026-10-09 and 2026-10-10 on 2.1.296): `/v1/messages` and `/v1/messages/count_tokens` are served; the model name must be one the endpoint lists; with an empty `CLAUDE_CONFIG_DIR` the filler `ANTHROPIC_API_KEY` is the credential used.
- `--bare` disables every hook: wire hooks registered over stdin and `--plugin-dir` plugins' hooks, although the init frame lists the plugins as loaded (SPIKE.md §6). Hence local workers are not `--bare`, and isolation comes from the config dir, `--setting-sources ""` and `--strict-mcp-config`.
- A `-p` host can register hooks over stdin (`initialize.hooks`) and answer each `hook_callback` after a wait bounded only by the declared `timeout`, honoured up to `2147483` s; a plugin hook has the 10 s budget, paused during `$.*` calls. A wire or plugin `allow` overrides a `dontAsk` deny. A plugin's `tool.call` wraps its `tool.check`.
- Stdin user turns during a turn queue to the next tool boundary and need a `priority`; `interrupt` ends a turn mid-generation and the session survives; there is no per-tool abort (host repo measurements, to re-check, SPIKE.md §6).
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

Local worker items, verified at the start of §16 step 2 (the `--bare`, hook-allow-under-`dontAsk`, isolation-flag and wire-hook-timeout items were settled on 2026-10-10, SPIKE.md §6):

- That `claude -p --resume <session id>` with the full launch line continues the same session rather than a copy, and accepts the pending stream-json turn on stdin.
- That a plugin `allow` overrides the `dontAsk` deny as the wire allow does (only the wire allow was measured), and that `dontAsk` never blocks a headless process.
- That the worker mod's `session.compact` hook can deny autocompaction, and that a `tool.call` hook can replace a tool's result after `next()` (ordering verified, replacement not).
- On 2.1.296: `priority: "now"` on a stdin user message cancels at the tool boundary as the host repo measured on 2.1.251; the `interrupt` control request's behaviour and extra-turn cost; whether `AgentSpec.permissionMode` accepts `bypassPermissions` for read-only hub agents and no prompt ever reaches the hub under it.
- That `ANTHROPIC_CUSTOM_HEADERS` reaches llama-router, and that `CLAUDE_CODE_MAX_CONTEXT_TOKENS` is what the engine's context accounting keys on.
- That each Qwen model's tool calling works through llama.cpp's Anthropic handler with the engine's requests as sent (beta headers, `cache_control` blocks, thinking parameters, `tool_choice`), and what the engine does with a `count_tokens` answer from it.
- That stream-json carries full `tool_use` inputs and tool results, and the per-turn usage fields fleetd needs for the token budget.
- The sandbox network route: that bubblewrap's `--unshare-net` leaves loopback up, and the forwarder from `127.0.0.1:11434` inside to llama-router's Unix socket; or `pasta` as the alternative.
- Hub isolation: whether `--setting-sources ""` with `--strict-mcp-config` keeps installed plugins, settings hooks and MCP servers out of the hub while OAuth keeps working, and whether built-in plugins (the spike hub ran `cc-plugin-agents-md` and `cc-plugin-diff`) need excluding too.
- Whether `--settings` `env` reaches the background session's environment early enough for `CLAUDE_CODE_*` variables read at startup, and is restored by a bare `--resume`.
- `$.prompt.submit` in the chat session while a turn is running or while the user has typed but not sent a prompt: queued, refused or interleaved. Digest delivery depends on it.
- That `claude stop` then a bare `--resume` is clean for a hub whose heartbeat stopped while the session was still running.
- The usage fields on `$.model.complete` results and `turn.complete`.
- `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` behaviour, and the variable that drops the Claude Code marker (`CLAUDE_CODE_ATTRIBUTION_HEADER` and `CLAUDE_CODE_SIMPLE` are the nearest candidates in this build).

Outside this repo, on the router side: the `/status` shape (per-instance slot occupancy and phase, queue depth per model; no per-conversation reporting needed, §5); the allocation structure behind `/router`, which is moving from fixed GPU assignments to resource-based allocation and which fleetd reads only as residency; and KV-cache save and restore across swaps keyed on `X-Conversation-Id`. The `/status` route with `busy`, `queued`, `phase` and `reasoning_recoveries` that earlier revisions cited was Strata's, which answered on port 11434 on 2026-10-09; it is not llama-router's and `reasoning_recoveries` is gone from this design.

## 16. Implementation order

Each step ends with something runnable and tested before the next starts.

1. **fleetd core**: config loading (`endpoints.json`, `agents/*.json`, `loops.json`, `merge.json`, `policy.json`), endpoint discovery and monitors, SQLite schema (tasks, attempts, deps, tool calls, hub events with claim state, asks, approvals and grants, attachments, observations, usage), task DAG and state machine including the judge gates, socket API with all four request groups (client, hub, worker, gate), claim protocol, protocol version, attachment liveness, daemon lock, tail client. Fake-endpoint tests.
2. **local workers and git: fleetd launcher, mod worker role and the worker-side policy point, together**, since a worker process runs nothing without its pre-tool check. First verify the §15 local worker items and settle the policy point (REVIEW-2026-10-10.md). fleetd: the bubblewrap line and the forwarder, the `claude -p` launch line with the per-type `--system-prompt-file` (stable prefix first), `--tools` and `--mcp-config`, `X-Conversation-Id` per session, the control-protocol host (`initialize` with the hook registration, `hook_callback` answers with hold, `interrupt`), stream-json reader (tool calls into the log, usage, `result`), stdin turns with priorities for the first prompt, resume after a park, the handoff request and the stop sequence, replacement sessions from handoffs, `--resume` after a fleetd restart, gate commits and attempt snapshots, merge and land runner with recovery, loop detection on write-tree hashes, active-time accounting from stream-json with queueing estimated and holds excluded, scheduler with holds, pause and stop, per-model limits and observations. Mod worker role: `attach`, the four `fleet_*` worker tools, `tool.describe`, the `session.compact` deny, the oversized-result `tool.call`. Policy point: asks and approval records, the streak stop, Bash policy, fail-closed on a lost fleetd for policy but not for a hold, `claude plugin test` coverage where it is the plugin. Ends with one local task through tests ⇄ judge-tests stubbed by a fixed verdict.
3. **mod hub role and mod-warden hub mode**. First re-check the §13 facts on the installed version, then verify the remaining §15 engine items. Hub: launch flags and isolation, attach and heartbeat, tail reader with claim and poll fallback, Anthropic executor (router calls with the decision schema, judge spawns, Claude worker spawns, resume by message), mod-registered `fleet_*` tools, usage reporting and pacing, spawn and `agentId` registration, `session.receive` consumer. Warden: `agentId` lookup with registration wait, `Agent` and `SendMessage` rules, engine-origin worker deny, Bash wrapper rewrite, pacing delay.
4. **mod, client role**: allowlist guard, `prompt.compose` and `tool.describe`, `fleet_*` tools, attach with cwd, detach, re-attach on `/clear`, `session.compact` hook, wake polling and digest handling.
5. **UI**: band, `/fleet` pane and task detail, commands (approve with scope, deny, grants, land and retry among them), toasts.
6. **Launchers**: fleetd systemd unit and in-mod fallback, release copy for the production hub, hub launch with the stored id, resume, upgrade as a fresh hub, `config.example/`.
7. **End to end**: one real feature through the phase pipeline on a scratch repo, then the first real task.
