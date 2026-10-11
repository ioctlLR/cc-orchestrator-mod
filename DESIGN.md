# Fleet orchestrator mod — design

Living document. Design settled 2026-10-09; spike done the same day (SPIKE.md); first and second design reviews folded in 2026-10-09; local workers moved from a hand-built loop to `claude -p` processes on 2026-10-09; third review and the wire-hook spike (SPIKE.md §6) folded in 2026-10-10, which dropped `--bare`, autocompaction and SIGTERM-first stops; the remaining findings of that review ruled on 2026-10-11, which settled the wire hook as the policy point with policy evaluated in fleetd, replacement sessions in place of `--resume`, polling in place of the push channel, no socket in the sandbox, the mechanics of routing in code, and deferred parkable Claude workers to a later phase (§12b).

## 1. Goal and principles

A Claude Code mod that turns an interactive session into a delegating orchestrator over a fleet of agents, some on Anthropic models, some on local models behind an OpenAI-compatible endpoint.

- The chat session discusses and assigns. It does not do the work. A tool allowlist on the chat session enforces this.
- Every agent gets only the tools, MCP servers and skills its type declares. The hub's main loop has no role, so it gets no tools.
- Approvals are human-only. No model, chat or judge, can answer a permission ask.
- Only the chat session is long-lived from the user's point of view. Workers are one task attempt each. Judges are stateless over the task store. The hub is long-lived but its own model loop never runs.
- Routing is code. fleetd creates a pipeline from a template, retries and escalates by rule, and walks a fixed ladder. A model (Haiku, in the hub) is called only for text that needs no judgement: digests, fact answers from the store, and an agent-type choice under steering (§10).
- Every worker runs inside a Claude Code engine. In v1 every worker is local: a `claude -p` process pointed at the local endpoint. Claude workers as hub subagents are a later phase (§12b). Nothing in the fleet runs a model loop of its own.
- The sandbox is the control; permission asks are for true gates. A local worker inside bubblewrap cannot reach the user's files, credentials, network, git refs or fleetd, so almost every call is allowed by construction and the user is asked only about what reaches past the sandbox: landing, anything a `network` type does, and whatever a type's owner marks grey. Read-only hub agents run in bypass mode.
- One policy, one audit trail: fleetd evaluates the policy for every tool call in the fleet and the engine that made the call enforces the verdict through its pre-tool check. For a local worker that check is the wire `PreToolUse` hook fleetd answers on the process's own pipes; for a hub agent it is the warden plugin's `tool.check`, which sends the call to fleetd and applies the verdict it gets back. The worker's `fleet_*` tools are stubs; fleetd records each call from the hook (§10).
- Workers never move a git ref. fleetd commits at the pipeline's judge gates (§4), and only a land the user approved touches the user's branch.
- Results reach the chat as digests, never raw transcripts.

## 2. Topology

```
 chat session(s)                      fleetd (Node 22 daemon)                 hub session
 ┌────────────────────┐   socket    ┌──────────────────────────┐   socket   ┌─────────────────────────┐
 │ fleet mod (client) │◄───────────►│ scheduler, routing rules │◄──────────►│ fleet mod (hub role)    │
 │  allowlist guard   │             │ task store (SQLite)      │  (polled)  │  Anthropic executor:    │
 │  fleet_* tools     │             │ local worker launcher    │            │   Haiku calls, judges,  │
 │  panes, band       │             │ policy evaluator         │            │   Fable                 │
 │  ask answering     │             │ pending-asks queue       │            │  no UI                  │
 └────────────────────┘             │ endpoint monitors        │            │ fleet-warden plugin:    │
   connects/disconnects             │ hub supervisor           │            │  tool.check → fleetd    │
                                    │ merge and land runner    │            └─────────────────────────┘
                                    │ gate commits, snapshots  │
                                    │ sandbox (bwrap)          │
                                    └──┬──────────────┬────────┘
     stdin/stdout stream-json          │              │ /router /status /v1/models, and each
     + wire PreToolUse hook            │              │ instance's /props /slots (monitoring only)
                                       ▼              ▼
 local worker processes, one per attempt, each inside bwrap          localhost:11434/v1 (llama-router)
 ┌─────────────────────────────────────────────────────┐  /v1/messages   Anthropic Messages API and
 │ claude -p, cwd = worktree, ANTHROPIC_BASE_URL        │───────────────► OpenAI-compatible, a resident
 │  fleet mod (worker role): fleet_* stub tools,       │  X-Conversation-Id   set of models across GPUs,
 │  tool.describe, compaction deny; no socket          │                 swaps on request; + future endpoints
 └─────────────────────────────────────────────────────┘
 phase 2: a cloud messaging platform bot (Discord, Telegram or another) = another fleetd client (digests out, answers and approvals in, owner-only)
```

- **fleetd** is global: one per user, daemonized, outlives mod reloads and sessions. It owns the SQLite store, the scheduler and the routing rules, the policy evaluator, the local worker processes, the pending-asks queue, the hub's lifecycle, every git write (gate commits, attempt snapshots, merge, land, cleanup) and the bubblewrap sandbox. It never calls a model: completions go from worker processes to the endpoint, Anthropic calls run in the hub, and fleetd only reads the endpoint's status routes. Local workers are its children and die with it; the hub is not (§11a).
- **local workers** are `claude -p` processes that fleetd launches, one per attempt, with `ANTHROPIC_BASE_URL` pointing at the endpoint and a filler `ANTHROPIC_API_KEY`. Not `--bare`: on 2.1.296 `--bare` disables every hook, the wire hooks a host registers over stdin and the hooks of `--plugin-dir` plugins alike (SPIKE.md §6), and the worker needs both. Isolation comes instead from an empty per-session `CLAUDE_CONFIG_DIR` (so no OAuth and the filler key is the credential), `--setting-sources ""` and `--strict-mcp-config` (no user settings, installed plugins or MCP servers; verified) and the sandbox's tmpfs home. Each runs inside bubblewrap with cwd set to the worktree, loads the mod in `worker` role from `--plugin-dir`, and speaks stream-json on stdin and stdout to fleetd, which is also the host of its control protocol: fleetd registers a wire `PreToolUse` hook at `initialize` and answers every `hook_callback` with the verdict of its policy evaluator (§6). Nothing else connects the worker to fleetd: no socket is mounted, the worker mod's `fleet_*` tools are stubs whose inputs fleetd records from the hook, and an oversized tool result is written to the task's artifact dir (§7). The engine supplies the built-in tools, the permission path and session persistence; compaction is denied (§7); llama-router supplies the Anthropic Messages API (`/v1/messages` and `count_tokens`, verified 2026-10-09). Measured on 2.1.296: the §11a line's prefix is 63 tokens above the `--bare` equivalent, the built-in plugins' and engine's sections being stripped by environment variables and two settings. The launch line is in §11a.
- **hub** is a Claude Code background session, launched by fleetd from a trusted directory in its own systemd scope with the one launch line in §11a, whose only job is to host the mod in `hub` role, because the session credential never leaves the engine. Its main loop is never prompted; all Anthropic work runs from `session.start` via `$.agent.spawn` and `$.model.complete`. Verified (SPIKE.md §1): it starts idle with no prompt, `session.start` fires at once, timers keep running, `$.agent.spawn` works from a timer. It survives chat sessions and fleetd restarts, is listed by `claude agents --json`, and can be opened with `claude attach <id>`. Resume, restart and upgrade are in §11a. `--plugin-dir` folders are watched, so the mod hot-reloads there. A reload kills any in-flight call, so the production hub loads a pinned release copy (`~/.local/share/fleet/<version>/mod` and `.../mod-warden`), and only a dev hub (`fleet-hub-dev`, against its own fleetd socket) loads the repo folders. `--model haiku` only makes an accidental main-loop turn cheap; every agent type names its own model. The main loop has no tools and every delivery addressed to it is consumed (§6, Hub main loop), so an accidental turn can do nothing. The hub is isolated from the user's own setup: no user, project or local settings, no installed plugins, no MCP servers beyond the mod's own (§11a). The spike hub ran the hooks of the user's installed plugins, which this rules out.
- **fleet-warden** is a second, tiny plugin loaded beside the mod in the hub only. The engine skips a plugin's own hooks on everything its own code raised, including every call in the loop of an agent it spawned, but another plugin's hooks run on those calls with `next.origin.plugin` naming the mod. So the mod acts and the warden enforces: its `tool.check` sends every call from a fleet-spawned agent (judges, Fable, a Haiku spawn with tools) to fleetd as `check_call` and applies the verdict. It evaluates nothing itself, so the policy rules exist once, in fleetd, for local workers and hub agents alike. It has its own `userConfig.socket` and its own request group (§11).
- **chat sessions** are thin clients. Several may attach; none is special. A chat mod attaches with its `$.session.id()` and cwd, and re-attaches whenever that id changes (`/clear` and `/new` fire `session.end` with `reason: 'clear'` and no `session.start` after it, so the mod re-reads the id on the next `turn.start`). fleetd maps the cwd to a project (`git rev-parse --git-common-dir`, so a linked worktree maps to its repo; or none). A chat can create and see tasks in any project (chat scope is global). The orchestrator mode (the allowlist guard, the prompt section and the tool re-descriptions, §10) is off until `/fleet on` and remembered per project (§9); the `fleet_*` tools, pane and band work in either mode. Wakes are pulled, not pushed: the chat mod polls fleetd (§11). A project's digests go to the newest live chat attached in that project, else to the newest live chat anywhere, and are held while no chat is live. An attachment is live while it polls; one that misses `policy.json`'s number of poll intervals expires, and `session.end` detaches cleanly.
- **Why these processes.** The hub holds what only an engine with the Anthropic credential has: `$.agent.spawn`, `$.model.complete`, the built-in tools and the subagent loop. A local worker is an engine too, so it gets the built-in tools, the permission path and session persistence for free, and no credential question arises because its empty config dir leaves only the filler key. fleetd holds what no engine process can: listen on a socket (nothing in `$` accepts a connection), keep real storage (`$.store` 4 MiB, `$.fs` 4 MiB per file, no append), keep a worker process or a git operation running through a mod reload or a hub respawn, and schedule across all of them. Judgement lives in the hub because it is an Anthropic model call; routing lives in fleetd because it is rules over the store.
- One mod codebase, role from `userConfig`: `client`, `hub` or `worker`.
- **Work isolation**: one git worktree per pipeline root (one tests ⇄ judge-tests → implement → review ⇄ fix → judge-phase sequence, §4), shared by its tasks in turn, on the branch `fleet/<root-task-id>` created from the repo's integration branch so a pipeline sees earlier merged work; the DAG keeps writers in a chain from overlapping. Workers cannot commit: their sandbox mounts the git dir read-only (§6). Merge runs in a per-repo integration worktree. Landing in the user's checkout is a separate, human-approved step (§4 Land). Worktree, branch and snapshot refs are removed when the pipeline closes (§4 Cleanup).

## 3. Roles and models

| Role | Model | Lifetime | Scope | Runs where |
|---|---|---|---|---|
| chat | user-set (default Sonnet 5.5) | the session | global | chat session main loop |
| routing | none: fleetd rules over the store | per event | global | fleetd (§4 Routing) |
| Haiku text | Haiku | stateless, per call | global | hub, `$.model.complete`; a short `$.agent.spawn` when a fact answer needs the store tools |
| project judge | Opus | stateless, per judgement | project | hub, `$.agent.spawn` |
| general judge | Opus | stateless, per judgement | global | hub, `$.agent.spawn` |
| escalation | Fable | per escalation | project | hub, `$.agent.spawn` |
| merge, land, bootstrap | none: fleetd scripts | per run | one per repo | fleetd child process; outcome in the task store |
| local workers | per agent type | one task attempt | project | `claude -p` process launched by fleetd, cwd `<worktree>`, in bubblewrap, `--permission-mode dontAsk` plus hook allow |
| Claude workers | later phase (§12b) | | | |

Read-only hub agents (judges, Fable, Haiku spawns) run with `permissionMode: bypassPermissions` in their `AgentSpec` (pending the §15 check that the spec accepts it), since nothing they hold can do harm and no prompt may ever reach a detached hub. The hub session itself is never launched in bypass.

An attempt is one worker's run of one task, and the word means nothing else in this document. `max_attempts` bounds failed attempts: a park (`needs-approval`, `needs-input`) and a replacement session continuing from a handoff (§7) do not use it up. A judge sending work back creates a new task node, not a new attempt.

Agent type sets the model. The attempt record carries the resolved `endpoint/model` it actually ran on, for audit and accounting, since steering to a `local_equivalent` or a type edit can change it between attempts; the task record's `model` is only an explicit override. The task may carry `judge: project | general`, which fixes the judge; by default the project judge judges a task with a project and the general judge one without.

Haiku answers only what it has authority over: facts in the task store (who got or will get what, a task's state, what is recorded for it). It makes no judgement calls and no routing decisions. Tools for every role are in §10. Project judge: read-only tools scoped to the project. General judge: read-only tools, unscoped. Workers: per type (§6).

## 4. Task model

### Record

```
task {
  id, project, root, parent?, deps[]      -- DAG; deps must reach `done`; root is the pipeline root (self for a root)
  kind: spec | tests | judge-tests | implement | review | fix | judge-phase | merge | land
  agent_type, model?, judge?: project | general   -- model: explicit override only; the attempt records the resolved one
  state, attempt, max_attempts, priority
  worktree, branch                        -- the pipeline root's
  spec, acceptance
  budget { active_ms }
  created_by: chat | fleetd | judge | task:<id>
  artifacts[], handoff
  timestamps
}
root fields (on the pipeline root only) {
  test_rounds, review_rounds              -- counters: tests ⇄ judge-tests, review ⇄ fix
  last_gate_commit
}
```

`max_attempts`, the round limits, the active-time limit and `priority` default from `policy.json` and can be set per task at `fleet_assign` (§10). `artifacts[]` is written by fleetd: it indexes the task's artifact dir (§8) at every attempt end.

### States

`queued → ready → assigned → running → {done | failed | blocked | needs-input | needs-approval | escalated | cancelled}`

- `ready` when all deps are `done`; `blocked` when a dep failed and the routing rule has not yet resolved it (retry or escalate, below).
- `needs-input`: the worker asked a question (`fleet_ask`) and waits for the answer, which climbs the ladder (§6, Who answers). Wakes chat only when the question reaches the user. Returns to `running` when the answer is delivered.
- `needs-approval`: a tool call or a land awaiting a human answer (§6, §4 Land). Shown in the pane, not a chat wake unless aged past `policy.json`'s threshold. Returns to `running` on approval, with the worker told the verdict either way; a denied call is still the worker's turn to handle, so denial does not fail the task by itself. Neither parked state has a timeout.
- `escalated` is transient and carries the trigger. The ladder (Escalation, below) resolves it by creating new nodes (a spec-revision, a fix, a rebase) or by a human decision, and the escalated task then ends `cancelled` (superseded by the new nodes) or returns to `queued` (retry). A task sent back by a judge is not escalated: the send-back is a new `queued` node whose deps point at the judge node.
- `done`, `failed` and `cancelled` are terminal for a task. A `failed` attempt under `max_attempts` returns the task to `queued`.

### Phase pipeline (default for a feature)

```
spec (chat, with the user) → tests (local) ⇄ judge-tests (Opus) → commit
   → implement (local) → review (local) ⇄ fix (local), bounded by review_rounds
   → judge-phase (Opus) → commit → merge (fleetd, §Merge) → land (fleetd, on the user's approval, §Land)
```

The spec and acceptance are drafted by the chat with the user and arrive with `fleet_assign`; fleetd creates the pipeline's nodes from the template (Routing, below). Every node of one pipeline works in the root's worktree on the root's branch, in DAG order. A worker ends every turn with `fleet_handoff` carrying an outcome (§10): `done`, `blocked`, `awaiting-approval`, `awaiting-input` or `gave-up`, and a reviewer adds `review: accept | changes`. That outcome, not the stream-json `result`, is what the state machine reads; a turn that ends without one is treated as `gave-up` with a handoff fleetd builds from the transcript (§7). fleetd does not run the test suite after every attempt: the review task runs the tests as part of its job, and fleetd runs the `merge.json` test command once before the judge-phase call and once in the merge.

The two judges are the gates, and each ends with `fleet_verdict` (§10):

- **judge-tests** accepts, and fleetd commits the tests to the pipeline branch; or sends them back with notes as a new `tests` node appended with deps, bounded by the root's `test_rounds`; or escalates.
- **judge-phase** runs once review ⇄ fix has converged (the reviewer's handoff says `review: accept`), with the test report fleetd produced just before the call. It accepts, and fleetd commits the work and queues the merge; or sends the work back with notes as a new `fix` node, which restarts the review ⇄ fix cycle under `review_rounds`; or escalates.

A spec flaw or a nontrivial architecture call, raised by a worker (`fleet_escalate`), a reviewer or a judge, goes to a spec-revision task (kind `spec`) run by the project judge, then Fable if the judge cannot settle it, then the user. A revised spec restarts the pipeline from tests on the same worktree and branch: fleetd snapshots the worktree as usual (Commits and snapshots), resets it to the root's `last_gate_commit`, and appends a fresh tests node; committed tests are revised, not discarded. Whether the restarted implement task is shown the diff of the abandoned work is the reviser's call: the spec-revision verdict carries `carry_snapshot: true | false`, and when true the diff is referenced in the implement task's first turn.

### Routing

Routing is code in fleetd, driven by the state machine, and never a model call:

- `fleet_assign { kind: feature }` instantiates the pipeline template above; `kind: task` creates one node of the given kind with the given type and deps.
- A failed attempt under `max_attempts` requeues the task from the failed attempt's tree and handoff; at `max_attempts` the task escalates.
- A judge's `send-back` appends the node its gate defines; rounds exhausted escalates.
- A merge failure passes to the project judge with the report (Merge, below).
- A `fleet_ask` or `fleet_escalate` enters the ladder (Escalation, below) at the rung the ladder names; fleetd answers fact questions itself from the store where it can, or through a Haiku call, and passes everything else to the judge.
- Agent-type choice is fixed by the template or the assignment; under steering (§5) the type's `local_equivalent` is substituted by rule, and only an ambiguous choice (several candidates) is put to Haiku.

Haiku is called for three things only, each a tool-less `$.model.complete` with a fixed input budget (§7): a digest for the chat, a fact answer phrased from store records, and an agent-type choice between candidates fleetd lists. None of these moves a task.

### Commits and snapshots

Workers never commit. fleetd commits at the two gates, with a message built from the task record (pipeline, phase, task ids, the judge's notes). It always passes an explicit `GIT_DIR` and `GIT_WORK_TREE` from its own records, never relying on the worktree's `.git` file, which a worker could have rewritten.

Every attempt's end (done, failed, or stopped with a handoff), every park (`needs-approval`, `needs-input`, which does not end the attempt) and every spec-revision reset is also snapshotted, off the branch: fleetd adds the tree to a temporary index (`GIT_INDEX_FILE`, `git add -A`, which respects `.gitignore`), runs `git write-tree`, and `git commit-tree` onto the branch head, stored as `refs/fleet/<root>/<task>/<attempt>/<seq>`, where `seq` counts the snapshots of one attempt so a repeated park never collides. Because `.gitignore` governs what a snapshot and the loop detector see, policy denies a worker's file-tool writes to any `.gitignore` as it does to `.git` (§6). Snapshots are a failed attempt's rollback point and the diff between attempts that judges are shown; the same write-tree is the loop detector's file-tree hash. They are deleted with the pipeline (Cleanup, below). A retry starts from the failed attempt's tree with its handoff, unless a judge rolls back to a snapshot or the last gate commit (choosing a rollback is a judgement call, so never a rule's).

### Merge

No agent and no hub. fleetd runs the merge script as its own child, since it outlives hub restarts and owns the integration worktree's state, with output to a report file under the task. The integration worktree (`worktrees/<repo-id>/_integration`) is fleet-owned and touched only by merges, one at a time. Worktrees share the repo's refs and objects, so nothing is fetched.

- The integration branch is created from the land target branch (`merge.json`) on first use. Pipeline branches are created from integration.
- Every run starts with recovery: if `MERGE_HEAD` exists, `git merge --abort`; if the tree is dirty, `git reset --hard` to the integration head.
- It then merges the target into integration (`git merge --no-edit <target>`), so integration always contains the user's latest work and Land stays a fast-forward.
- Then `git merge --no-commit` of the pipeline branch, the repo's test command from `merge.json` inside the sandbox (§6), commit if clean, abort otherwise.

A successful merge needs no model call: fleetd marks the task done and queues the land. A failure (a conflict in either merge, or failing tests) goes straight to the project judge with `{ status, report_path }`, the report summarised by a Haiku call when it exceeds the judge's input budget (§7); the judge decides: a fix task, a rebase task, or chat.

### Bootstrap

A fresh worktree has no dependencies or build cache, and the sandbox has no network, so `merge.json` names a `bootstrap` command per repo (`npm ci`, `cargo fetch`, ...) and the package caches it needs. fleetd runs it on creation of every pipeline worktree and of the integration worktree, inside the same bubblewrap mounts as a worker but without `--unshare-net`, with the named caches bound writable. Its output is a report under the root task; a failing bootstrap fails the pipeline root before any attempt starts, and the integration worktree's failure fails the merge. A worker's own test runs stay offline.

### Land

Integrated work reaches the user's checkout only on the user's approval. After a successful merge the land task waits in `needs-approval`, answered from the pane or `/fleet land <repo>`, which can also be run at any time. fleetd first checks that integration contains the target (`git merge-base --is-ancestor <target> <integration>`); if not (the user committed, rebased or force-pushed the target), it runs a merge-only pass (recovery, target into integration, tests) and asks again. It then finds the checkout that has the target branch checked out (`git worktree list --porcelain`), and runs the script in land mode there, `git -C <checkout> merge --ff-only <integration>`, only when `git status --porcelain --untracked-files=no` is empty. Otherwise it changes nothing and tells the user the integration head and that a fast-forward is possible once the tree is clean, or, when the target is not checked out anywhere, the command to run. It never touches a dirty tree, never makes a non-fast-forward merge in the checkout and never switches a branch. It runs in the checkout because git will not move a branch that is checked out in another worktree.

### Cleanup

A pipeline closes when its land is done or its root is cancelled. On close fleetd removes the worktree (`git worktree remove --force`), deletes the `fleet/<root>` branch, prunes `refs/fleet/<root>/*`, and deletes the workers' `CLAUDE_CONFIG_DIR`s under `workers/<task>/`; the tasks' artifact dirs stay for `policy.json`'s `retention_days` and are then deleted. A pipeline with no state change for `stale_days` is marked stale in the pane and, after a chat wake naming it, cancelled by fleetd, which closes it the same way. `/fleet gc` runs both passes on demand.

### Escalation

One ladder for a worker's question and for an escalation alike: fleetd rules → project judge → Fable → user. fleetd answers what a rule or the store can (facts, phrased by Haiku when a sentence is wanted) and passes everything else to the judge; the judge answers, marks it user-only and skips Fable, or passes it to Fable; Fable answers or passes it to the user. A reviewer is never a rung: an escalation raised during review is recorded in the review and enters the ladder at fleetd. Chat is woken when an escalation or a question reaches the user, on a top-level completion, on an approval (tool call or land) aged past `policy.json`'s threshold, when a pipeline goes stale, and at the Anthropic hard cap (§5).

Defaults, all in `policy.json`: 3 test rounds and 3 review rounds per pipeline, 2 attempts per task, 45 min of active time per local task. Rounds exhausted at a gate escalates one rung above that gate's judge, so to Fable. Active time is the time the endpoint spends serving the task's requests plus the task's own tool runs; queueing for a slot, swaps, holds (§5), and parking in `needs-approval` or `needs-input` do not count. fleetd measures it from the worker's stream-json: a request starts at the tool result or user turn it follows and ends at its `message_stop`, and the queueing inside that span is estimated from the instance's slot occupancy and the router's queue at the time (§5). It is a budget against runaway work, not billing, so that estimate is accurate enough; nothing depends on the router keeping per-conversation timings.

Triggers: rounds exhausted; attempts exhausted; a `gave-up` or `blocked` outcome in a handoff; `fleet_escalate`; context budget hit without a clean handoff; active-time limit; loop detection (below).

### Loop detection

Local workers (fleetd reads the worker's stream-json output, which carries every `tool_use` block, every tool result and, with `--include-partial-messages`, the text as it streams):

- A call sequence (names + normalised inputs) of length 1 to k repeated r times in a row while the worktree's file-tree hash stays unchanged. fleetd recomputes the hash after every call that can change files, with `git write-tree` over a temporary index (incremental, respects `.gitignore`). This covers a single repeated call, an Edit/Write that changes nothing, and a test loop that fails the same way with no fix in between; re-running tests after a real edit is not a loop.
- Same tool error N times in a row.
- Thinking or output run past 16k tokens with n-gram repetition above a threshold.
- No new artifact or diff over X minutes of active time (backstop).

On trigger: the stop sequence below, then mark the attempt failed with the trigger and let the scheduler decide retry or escalate.

**Stop sequence** for a local worker, used by loop detection, `/fleet stop` and `/fleet pause` (§9) and the context threshold (§7). A kill without a handoff leaves the next attempt nothing, so the order is: ask for the handoff, let the turn end, then kill.

1. At a tool boundary: fleetd writes the handoff turn to stdin with `priority: "now"`, which cancels the in-flight turn at its next tool boundary and runs the handoff request as its own turn (SPIKE.md §6; a stdin message without a priority merges into the running turn and silently drops its remaining tool calls, so every turn fleetd writes carries one). The wire hook also denies the pending call with a reason saying to hand off now, with `fleet_handoff` the one call still allowed.
2. Mid-generation, with no tool boundary coming (runaway output under loop detection): the `interrupt` control request on stdin ends the turn; the process and session survive, and the handoff turn follows. It costs one extra turn, since the model first answers an injected rejection notice, so it is not the default.
3. Last resort, after N ignored denies or a dead stdin: `SIGTERM`, then `SIGKILL`, with the handoff built from the stream-json transcript fleetd kept (§7).

The error streak is counted from the stream-json transcript, denies included. On trigger every further call for that task is denied with a reason telling the worker to stop and hand off, and the attempt fails with the trigger when the turn ends. Hub agents (judges, Fable) get the same streak from the warden's `check_call` requests; on trigger the warden denies every further call and `maxTurns` ends the run, and the stop API in §15, once verified, cuts it short. A cancelled hub agent is handled the same way, and its result is discarded at `turn.complete`.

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
- **Swaps are fleetd's to sequence, through holds.** llama-router swaps when a request for another model arrives, so fleetd controls swaps by controlling which model is demanded. A worker's engine loop cannot be paused, but it can be held at two points that cost no model turn: between turns, fleetd simply withholds the next stdin turn (parked workers are this case); within a turn, at the next tool boundary, fleetd simply does not answer the wire hook's `hook_callback` (§6) until the hold lifts; the declared hook timeout is 24.85 days, so no budget is spent and no poll is needed. The model is then waiting on a tool result with no request in flight. To move from model A to B on a GPU they must share, fleetd marks every running A attempt `hold` and launches B's work at once: each A worker makes at most one more request, the one already in flight or queued, and is held at the boundary after it, so B waits a bounded, structural amount and no grace timer is needed. Release clears `hold` and the pending checks return; A's next request swaps back, and B's workers are held under the same rule. Hold time is excluded from active time. A task cancelled while held gets a deny with a stop reason instead of `go`. A worker streaming a long response cannot be held until it reaches a boundary, which is the only slack in the sequence. With the hold at the pre-tool check the held call runs after release, so the worker is fully frozen during the swap-out; holding after the tool instead would let a long test run overlap the other model's GPU time, a per-tool refinement for later if swap-backs idle the GPU. The router's own queue order does not matter under holds, since fleetd controls which model is demanded. The model with the most ready work (then priority) goes next; phases still tend to batch by model.
- **KV cache across swaps** is the router's. It saves the one or two current slots on a swap and restores them on return; older conversations re-prefill. So on a swap back fleetd prefers the most recently active conversations of that model, and keeps concurrent attempts per model near the saved-slot count.
- **Paused**: `/fleet pause` (§9) marks every local attempt `hold` and stops launches, so the GPU frees at the next boundaries; `/fleet resume` clears it. `/fleet stop` is a pause followed by the stop sequence (§4) on every local worker, so a reboot loses nothing and `/fleet resume` starts replacements from the handoffs. The hub needs no GPU and keeps running.
- **Per-model limits** from config: `max_parallel` active tasks and `max_total` assigned tasks, parked ones included. `max_parallel` defaults to the instance's `total_slots` minus one, so at most one fleet request per slot is ever queued and one slot stays free for the user's own one-shot requests; holds already keep cross-model demand off the router's queue. Behind that the engine's own request timeout is raised in the launch line (§11a) so a request waiting on a long prefill is never retried by the SDK, which would double the load.
- Ready tasks grouped by model; within a model, priority then age.
- **Anthropic** is an endpoint too (`api: claude-code`: the hub's engine, which fleetd never calls), limited by spend rather than slots. The hub reports token usage per call (`$.model.complete` results, `turn.complete`) to fleetd, which records it per model and per window. Config sets a rate and caps per window in weighted tokens (per-model weights; a subscription credential's limits are rate windows, not dollars). Levers as usage nears a cap, in order:
  1. Pacing: a delay of about a second before each send and after each response, scaled up with usage. The hub mod sleeps around `$.model.complete` and spawns; for a judge's own turns, the warden sleeps for the `pacing_ms` fleetd returns with each `check_call` verdict, which delays its next request. `pacing.max_ms` is capped at 5 s so that pacing, the registration wait (2 s, §6) and the fleetd round trip stay well inside the 10 s hook budget.
  2. Slower starts: new Anthropic tasks start at a reduced rate.
  3. Steering: fleetd substitutes an agent type's `local_equivalent` for new starts (§4 Routing).
  4. Hard cap: new Anthropic starts queue, in-flight work finishes, and the chat is told.
- fleetd records observed load time and throughput per model as scheduler tie-breakers.

## 6. Permissions and sandbox

Every tool call in the fleet is made by the engine the agent runs in: a local worker's by its own `claude -p` process, a judge's by the hub. fleetd evaluates the policy for both, once, and the engine enforces the verdict through its pre-tool check. Nothing is proxied.

Constraints that shape this: `$.http.fetch` times out at 30 s and a plugin hook has a 10 s budget, which pauses while a `$.*` call is in flight. A wire hook registered over stdin has instead a declared `timeout` in seconds that the engine honours; the largest safe literal is `2147483` (24.85 days), an omitted or zero value means 600 s, and a miss fails closed as one denied call (SPIKE.md §6). Nothing in the mod blocks on a human: a worker that needs one parks between turns, where no hook is running. Facts verified in the spikes (SPIKE.md §2, §6): a plugin's own hooks never see its own calls or its spawned agents' loops, so the warden plugin enforces them in the hub; a hook `allow`, plugin or wire, overrides an engine `ask` or a `dontAsk` deny, so no dialog ever opens for an approved call and no `--add-dir` is needed; a hook `deny` overrides a settings allow rule; a plugin's `tool.call` wraps `tool.check`, so anything after `next()` follows execution; `$.agent.spawn` is an `Agent` tool call underneath and passes through the same warden.

- **Local workers: the wire hook.** fleetd is the host of every worker's control protocol (§11). It registers a `PreToolUse` hook at `initialize` with `timeout: 2147483` and answers each `hook_callback`, which carries the tool name and full input, with the verdict of its policy evaluator: allow, or deny with a reason. The process is the correlation and the task is known, so the sandbox has already confined the call and the check's work is the hold (§5), the grey zone, matching an approved call, the streak stop, and recording the `fleet_*` stub calls. fleetd never answers a `hook_callback` for a worker it does not know; a worker never has a socket, so nothing inside the sandbox can reach fleetd. The audit trail for a local worker is the stream-json transcript itself, which also carries every call and its result.
- **Hub agents: the warden.** In the hub, `next.origin.plugin === 'fleet'` with `agentId` set is a fleet-spawned agent's own call (a judge, Fable, a Haiku spawn): the warden sends `check_call { agentId, tool, input }` to fleetd, which looks the agent up and returns `{ verdict, reason, pacing_ms }`, and the warden applies it. With `agentId` absent it is the mod's own `Agent` call (a spawn), allowed by fleetd only against a pending registration. A call with `agentId` set and any other origin comes from an agent the hub's main loop spawned through the Agent tool (SPIKE.md §1, test 5); nothing legitimate does that, so the warden denies it. Any other call is the chat's model and gets the engine's verdict beneath, tightened by the chat guard; the hub's main loop has no tools (Hub main loop, below). The warden evaluates nothing: every `check_call` is also the audit record, so there is no separate call log for hub agents.
- **Dispatch is leased.** The hub polls `poll_work` every second (§11); fleetd returns each pending event once with a lease, and the mod sends `ack { event_id }` when the event's result is recorded. An event whose lease expires without an ack (hot reload, hub respawn) is re-dispatched, so a hub that died mid-call simply gets the call again; an `anthropic_call` that has been re-dispatched `policy.json`'s number of times is failed. Local workers need none of this: their turns arrive on stdin and their output on stdout, with the process as the correlation.
- **Correlating a hub agent's call** uses `agentId`. Before spawning, the mod registers the pending spawn with fleetd (`register_spawn`); fleetd's allow of the matching `Agent` call marks it allowed and awaiting an id; `$.agent.spawn` resolves with the `agentId`, and the mod registers `agentId → task` (`register_agent`). The agent's loop starts at once, so its first call can reach the warden before that registration: fleetd holds a `check_call` for an unknown `agentId` for up to 2 s while any spawn is awaiting its id, and answers deny at once when none is.
- **Policy per agent type**, evaluated in fleetd for both checks: `allow` for file tools whose resolved real path is inside the task's worktree and for Bash matching the type's command-prefix allowlist; `deny` for out-of-policy, including file-tool writes to `<worktree>/.git` and to any `.gitignore` (§4 Commits and snapshots); `needs-human` for the grey zone. For a local worker the sandbox already confines paths (Sandbox, below), so the file-tool path check there is a second line and a clearer error. `Agent` is allowed only for the hub mod's own calls (`agentId` absent) that match a pending spawn in fleetd, and only for `fleet:*` types; `SendMessage` is never allowed in the fleet; no agent gets either (a hub agent by `agentId`, a local worker by not having them in `--tools`). The error streak (§4) is counted from the transcript for a local worker and from `check_call` for a hub agent.
- **Grey zone** (local workers only; hub agents are read-only and never ask): an engine's loop cannot be paused, and a hook deny reaches the model as a tool error (verified). Workers run `permissionMode: dontAsk` so nothing can reach a dialog in a headless process. For what policy marks needs-human, fleetd creates the ask and the deny reason tells the worker to end its turn with `fleet_handoff { outcome: awaiting-approval }`; when the turn ends the task parks in `needs-approval`, and approval resumes the worker with a message, the next user turn on its stdin (`--input-format stream-json`, the process stays alive while parked). On approval fleetd records `{ task, tool, normalised input, expires }` and allows one matching call; the resume message quotes the approved call and tells the worker to retry it verbatim. A retry that does not match goes through policy again and may raise a second ask. Denial is delivered the same way as a message saying so. There is no timeout: a parked worker costs nothing while it waits, and the aged-approval wake keeps the user informed.
- **Approval scope.** Whoever approves picks the scope: once (that call), task (the command prefix, for the rest of the task) or type (the prefix joins the agent type's allowlist as a grant in fleetd's store, for every task of that type until revoked with `/fleet revoke`). Without it a worker that runs the same grey-zone command repeatedly raises the same ask repeatedly.
- **Replacement, not resume.** A parked worker always has a handoff: the ask or question's deny reason asks for `fleet_handoff` before the turn ends, so a park is a handoff plus a live process. A parked worker whose process is gone (fleetd restart, crash) is not resumed; fleetd launches a replacement session (§7) whose first turn carries the task, the handoff and the approval or answer already recorded. The parked attempt did not fail, so `max_attempts` is unchanged (§3). `claude -p --resume` is not used anywhere.
- Workers never get `AskUserQuestion` or `ExitPlanMode`: a local worker gets only the type's `--tools`. `fleet_ask` replaces them: it returns text telling the worker to end its turn with `fleet_handoff { outcome: awaiting-input }`, fleetd records the question from the hook, the task parks in `needs-input` when the turn ends, and the answer resumes the worker by message, as in the grey zone.
- **Sandbox**: a command-prefix allowlist cannot confine a worker that can write files, since a test runner runs whatever the worker wrote, so a local worker's whole `claude -p` process runs inside bubblewrap, and its file tools and Bash are confined by the mounts rather than by checks. Mounts: the worktree read-write, as cwd; the repo's git dir read-only, so `status`, `diff`, `log` and `show` work and nothing can move a ref (verified, SPIKE.md §5); the `claude` binary, Node and the pinned mod dir read-only; `$HOME` a tmpfs with only the toolchain dirs the type declares (`home_binds`, read-only unless marked writable) bound in, so credentials under `~/.claude`, `~/.ssh` and `~/.config` are out of reach; the session's `CLAUDE_CONFIG_DIR` and the task's artifact dir writable; a private `/tmp`; the rest of the filesystem read-only. No fleetd socket is mounted: the worker's only channels to fleetd are its own stdio and the artifact dir. Network is unshared (`--unshare-net`, loopback only). The endpoint is reached over a Unix socket that llama-router also listens on, bound into the sandbox and bridged to `127.0.0.1:11434` inside the namespace by a small forwarder the sandbox starts before `exec`ing `claude`, so `ANTHROPIC_BASE_URL` is unchanged and a Bash command inside can reach the endpoint and nothing else; a type that declares `network` runs without `--unshare-net` (§15 verifies the forwarder route). fleetd builds the bubblewrap line, since it knows the worktree, the mounts and the type's flags. The merge script's test run and the judge-phase test run use the same line over the worktree in question, with no worker inside; the bootstrap run (§4) adds network and the writable caches.
- **Bash policy**, on top of the sandbox, checks the command: the type's command-prefix allowlist; `cd` denied; `git config`, `git commit`, `git update-ref`, `git branch -f|-D`, `git push` and `git remote` denied with a reason (the read-only mount is the real control; the reason tells the worker that fleetd commits). Paths in a Bash command are not checked: the sandbox confines them, and a path rule would reject `/usr/bin/python` and `/dev/null`. A global `diagnostics` prefix set (`rocm-smi`, `nvidia-smi`, `df`, `free`, `ps`, `uptime`) is available to types that declare it, outside project scope; it needs the device nodes bound in. The hook's `allow` means the engine's compound-command prompt never fires.
- Read-only types (judges, Fable, a Haiku spawn) get Read, Grep, Glob with path checks and no Bash. Git comes from the mod: `fleet_git_log`, `fleet_git_diff`, `fleet_git_show` and `fleet_git_status`, registered by the hub mod and executed by fleetd, which owns every git operation, knows `GIT_DIR` and `GIT_WORK_TREE` from its records, bounds the output and refuses paths outside the project. The diagnostics set, if declared, is the one Bash a read-only type may have.
- MCP: a local worker gets the type's servers with `--mcp-config <file> --strict-mcp-config`, written by fleetd per type. The wire hook sees MCP tools as ordinary calls and fleetd checks them against the type's `server:tool` allowlist.
- Skills: fleetd writes the type's skill markdown into the `--system-prompt-file` from the config skills dir.
- **Who answers.** A permission ask (`needs-approval`) is answered only by a human: the pane or `/fleet approve|deny`, and in phase 2 a messaging-platform bot restricted to the owner's user id. Asks only ever come from local workers, which park between turns on stdin, so no hook is running and no framework budget is spent while a human is away. A worker's question (`fleet_ask`) climbs the ladder of §4: fleetd rules → project judge → Fable → user. The user answers through an attached chat (the chat model's `fleet_answer`, the pane or `/fleet answer`). Neither kind times out; the aged-approval threshold in `policy.json` wakes the chat and the pane shows the age.
- **SendMessage guard.** The built-in SendMessage tool stays available because the engine's own subagent plumbing uses it, so misuse is caught at the event instead: a `session.send` hook in both roles refuses every model-originated send (`e.origin.kind: 'model'`) from the chat session or the hub's main loop, answering `{ isDelivered: false, reason }`. It cannot see an agent loop's sends, since the mod's own hooks are skipped there (SPIKE.md §2); the warden covers those by denying `SendMessage` and `Agent` to every call with `agentId` set. The mod itself never sends: nothing in v1 is resumed by message.
- **Hiding fleet types.** `agent.offer` answers `{ isOffered: false }` for every `fleet:*` type in both roles, so no model can spawn a fleet agent through the Agent tool; only the hub mod's `$.agent.spawn` does. In the hub it only matters for the main loop; agent loops have no Agent tool.
- **Hub main loop.** It has no role and gets no tools. The hub is launched with `--tools ""` if that leaves intact the pool `$.tool.call` and agent `tools` lists draw from (§15); otherwise a hub-role `tool.call` guard denies every model-originated call without an `agentId`. The hub's `session.receive` consumes every delivery, since any local session can send to it and nothing legitimate does.

### Minimal context for local workers

Local models are smaller and slower, so a worker starts with the least context that lets it do the task:

- `--system-prompt-file <file>` with the isolation flags, the six `CLAUDE_CODE_DISABLE_*` variables and the two settings of §11a leaves an engine prefix 63 tokens above `--bare`'s (measured 2026-10-10 on 2.1.296) under fleetd's own prompt, which has the stable parts first so tasks of one type share a cached prefix: role, then the skill text the type declares. The task spec and acceptance, the worktree path and the handoff note if any go in the first user turn. No CLAUDE.md, no environment block, no git instructions, no background-task section, no installed plugins or MCP servers, no bundled skills.
- Tools are the type's few only (`--tools`), and the worker mod's `tool.describe` shortens the built-in descriptions, which are long and Claude-tuned.
- No preloaded transcript.
- `CLAUDE_CODE_MAX_CONTEXT_TOKENS` is the model's context from discovery, so the engine's context accounting is right (compaction itself is denied, §7). Reasoning effort per model comes from `quirks` and is applied on the router side (A3B only accepts `high`); `--effort` is passed as well where the model honours it.

Hub agents (judges, Fable, Haiku spawns) get the equivalent: `AgentSpec.prompt` replaces the system prompt whole, `omitClaudeMd: true`, a short `tools` list, and the hub session launched with `--exclude-dynamic-system-prompt-sections` and the environment in §11a. Since agents' prompts are replaced whole and the main loop never runs, the variables that matter are `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` (sized to the fleet), `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` and the one that drops the Claude Code marker, still unidentified (§15). `CLAUDE_CODE_DISABLE_CLAUDE_MDS`, `CLAUDE_CODE_DISABLE_BUNDLED_SKILLS` and `CLAUDE_CODE_DISABLE_AUTO_MEMORY` are set for safety and not verified.

## 7. Context management

- **Local workers never compact.** The worker mod's `session.compact` hook denies autocompaction, which on a local model would cost a full re-read of the context to produce a summary and lose detail the worker chose nothing about. Instead fleetd watches the endpoint's own usage numbers turn by turn in stream-json and, at `policy.json`'s handoff threshold (about 2500 tokens of context remaining to start), writes a handoff turn with `priority: "now"` (§4, Stop sequence) asking for `fleet_handoff` within the handoff word budget (about 1000 words to start) and a stop. When the turn ends fleetd kills the process and launches a replacement session, a new conversation id, whose first user turn carries the task and the handoff. The replacement is a continuation, not a failed attempt (§3). A turn that overruns anyway gets a context error from the endpoint, the `result` carries it, and the same replacement path starts from the handoff fleetd builds from the transcript. `--max-turns` and the active-time limit still bound the work.
- **Oversized tool results never enter the context.** The worker mod's `tool.call` hook runs the tool with `next()`, then measures the result against the remaining context minus the handoff reserve. One that would overflow is written to the task's artifact dir (a writable mount, §6) and the model receives a short stub saying the result was saved and a handoff is due; fleetd sees the stub in the transcript, runs the handoff and replacement above, and the replacement's first turn carries the saved result, summarised or by path. The size cap is a `policy.json` knob.
- **Haiku calls** have no transcript: each is one tool-less `$.model.complete` whose input fleetd assembles from the task store to a fixed budget (`haiku.input_tokens`, default 8k), with the stable parts first. A digest gets the state changes since the last wake and the latest handoffs; a fact answer gets the records it is about; a type choice gets the candidates and the task's spec. Anything larger than its share of the budget (a long review history, a big merge report) reaches it, and the judge, as a summary produced by a prior Haiku call, with a pointer to the full artifact. Summarisation is never a local worker task: a process launch and a cold prefill for one summary cost more than the call.
- **Judge** carries nothing between calls either. A judge call gets diff, tests, spec, review history and, at judge-phase, the test report, compacted to a size budget by Haiku summarisation when needed, and ends with `fleet_verdict` or, for a question, `fleet_answer` or `fleet_escalate`. fleetd composes every judge and Haiku prompt; the hub only executes what the event carries.
- **Chat** gets one batched digest turn via `$.prompt.submit` per wake. Full artifacts stay in the store; `fleet_result` pulls detail.
- **Chat compaction** is the one long-lived context. The chat mod hooks `session.compact` and adds instructions to keep open task ids, pending asks and the project list, and re-injects a fresh fleet summary from fleetd after the compaction so nothing about the fleet depends on the summary's accuracy.
- **Handoffs a worker did not write** are still built by fleetd from the stream-json transcript it kept, so a worker that stopped, was killed or died with fleetd still leaves a usable note for its replacement.
- **Hub** main context never grows: no prompts are sent to it and every delivery addressed to it is consumed.

## 8. Storage

- SQLite in fleetd (`node:sqlite`): tasks, attempts (with the resolved `endpoint/model`, their sessions with engine session id and conversation id, snapshot refs and handoffs), tool-call log (from the stream-json transcript for local workers, from `check_call` for hub agents), hub events with lease state, asks, approval records and type grants, attachments, artifacts index, endpoint observations, Anthropic usage per model and window, agent-type registry snapshot with a version.
- Worktrees under `~/.cache/fleet/worktrees/<repo-id>/<root-task>`, plus one `<repo-id>/_integration` per repo (outside the main tree so git never sees them as untracked); artifacts, reports and saved oversized tool results under `~/.cache/fleet/tasks/<task>/`; a local worker's `CLAUDE_CONFIG_DIR`, holding the engine's own session transcript, under `~/.cache/fleet/workers/<task>/<attempt>/<session>/`. Attempt snapshots are refs under `refs/fleet/` in the repo. All of these are removed on cleanup (§4), artifact dirs after `retention_days`.
- Pinned release copies of the two plugins and of fleetd, for the production hub and the systemd unit, under `~/.local/share/fleet/<version>/`.
- Config in `~/.config/fleet/` (§12); secrets in the mod's `userConfig` sensitive fields. The local endpoint needs no key. Remote endpoint keys are a later phase (§12b); when they come they reach the hub through a settings file named on the launch line, never inline, since inline `--settings` JSON is visible in `ps`.
- The socket path is `userConfig` in both plugins, so the dev hub can point at its own fleetd; the dev fleetd takes `--state-dir` so it never shares the production store. `$.store` holds the per-project orchestrator-mode choice (§9) and mod-local settings. `$.state` holds pane state.

## 9. UI (client role only)

- **Orchestrator mode** is opt-in. The mod installs globally, but the allowlist guard, the `prompt.compose` section and the `tool.describe` rewrites (§10) are off until `/fleet on`, so an ordinary session stays ordinary. The choice is stored per project root in `$.store`, so a project once switched on stays on in later sessions until `/fleet off`. The band shows the mode. `fleet_*` tools, pane, band and the other commands work in either mode.
- `AbovePrompt` band: `fleet [on]: 3 running · 2 queued · 1 ask · llama-router: Flash-Next busy`.
- `/fleet` pane: task tree for the current project with state, agent type, model, attempt, age, stale marker; global summary header; hotkeys for detail, answer, approve/deny (with scope), land, cancel, retry.
- Task detail pane: spec, state history, last tool calls, handoff, artifacts.
- Toasts for escalations, new asks and stale pipelines. `$.ui.status` for fleetd connection state.
- Commands: `/fleet`, `/fleet on`, `/fleet off`, `/fleet status`, `/fleet answer <id> <text>`, `/fleet approve <ask> [once|task|type]`, `/fleet deny <ask>`, `/fleet grants`, `/fleet revoke <grant>`, `/fleet land <repo>`, `/fleet cancel <id>`, `/fleet retry <id>`, `/fleet gc`, `/fleet endpoints`, `/fleet pause`, `/fleet resume`, `/fleet stop` (§5, Paused: free the GPU at the next boundaries, or hand off and kill every local worker before a reboot or a planned fleetd restart).

## 10. Mod tools

| Who | Tools | Where they run |
|---|---|---|
| chat | `fleet_assign`, `fleet_status`, `fleet_result`, `fleet_answer`, `fleet_cancel`, `fleet_retry` | client mod, over the socket |
| Haiku spawn (fact answer needing the store) | `fleet_status`, `fleet_result`; Read, Glob, Grep scoped to `~/.cache/fleet/tasks/` | hub mod-registered tools (`$.tool.register`), gated by the type's policy |
| judges, Fable | read-only tools (§6), `fleet_git_log`, `fleet_git_diff`, `fleet_git_show`, `fleet_git_status` (executed by fleetd, no Bash); `fleet_verdict { decision: accept \| send-back \| spec-revision \| escalate, notes, carry_snapshot? }` at a gate; `fleet_answer` and `fleet_escalate` (to `fable` or `user`) for a question | hub mod-registered, run under `bypassPermissions` (§3) |
| local workers | `fleet_escalate { reason }`, `fleet_ask { question }`, `fleet_handoff { outcome, summary, next_steps?, review? }` | mod-registered stubs in the worker's own process: each returns fixed instruction text and writes nothing; fleetd records the call and its input from the wire hook (§6) |

There is no approve or land tool: those are the user's, through the pane and `/fleet`.

`fleet_assign { project?, kind: feature | task, spec, acceptance, agent_type?, task_kind?, deps?, priority?, judge?, max_attempts?, active_ms? }`: `project` defaults to the chat's cwd project; `feature` instantiates the pipeline template, `task` creates one node of `task_kind` with `agent_type`. Returns the root task id.

`fleet_handoff { outcome: done | blocked | awaiting-approval | awaiting-input | gave-up, summary, next_steps?, review?: accept | changes }` ends every worker turn and is the structured outcome the state machine reads (§4). `review` is required from a review task and ignored elsewhere.

Haiku calls (`$.model.complete`) return plain text for a digest or a fact answer and a single candidate name for a type choice; the hub validates a type choice against the candidate list fleetd sent, and an invalid reply is retried once, then the first candidate is taken.

Chat-session allowlist, active in orchestrator mode (§9): `fleet_*`, Read, Grep, Glob, WebSearch, WebFetch. Everything else, SendMessage and ListAgents included, is denied with a reason that says to assign it. Denied tools cannot be hidden, so a `tool.describe` hook rewrites their descriptions to say they are delegated here, and a `prompt.compose` hook appends an orchestrator section to the chat's system prompt: what the fleet is, how to assign, that it must not do the work itself.

## 11. Mod ⇄ fleetd protocol

Two channels, each used for what it is good at. Every channel is pulled or piped; nothing is pushed and no session sends to another.

1. **Requests to fleetd**: JSON over the Unix socket with `$.http.fetch({ socketPath })`. Every call is short (well under the 30 s fetch limit). Every `attach` carries a protocol version: the chat mod (installed copy), the hub (pinned release copy) and fleetd can be at different versions, and fleetd refuses an incompatible client with a message the band shows.
   - client: `attach { session_id, cwd, protocol }`, `detach`, `create_task`, `cancel`, `retry`, `answer`, `approve { ask, scope }`, `deny`, `grants`, `revoke`, `land`, `gc`, `status`, `result`, `poll_wakes`. The chat mod calls `poll_wakes` from a `$.clock.every` poll, which is also its liveness signal; due digests come back and the mod posts them as one batched turn with `$.prompt.submit`.
   - hub: `attach { role: hub, protocol }`, which returns the agent-type registry and its version for `$.agent.register`; `heartbeat`; `poll_work` → leased events (`haiku_call`, `judge_spawn`, `cancel { agentId }`) plus the current registry version, so the mod re-registers types when it changes; `ack { event_id, result }`; `usage`; `register_spawn`, `register_agent { agentId, task }`; `turn_complete { agentId, reason }`; and the calls behind the mod-registered tools: `status`, `result`, `answer`, `escalate`, `verdict`, `git { op, args }`.
   - warden: `check_call { agentId, tool, input }` → `{ verdict: allow | deny, reason?, pacing_ms }`, held up to 2 s for a pending `agentId` registration (§6); `match_spawn { input }` → `{ ok }` for the mod's own `Agent` call.
   There is no worker group: a local worker has no socket.
2. **Process pipes, fleetd ⇄ local worker**: stream-json both ways. fleetd writes user turns (the first prompt, a resume after a park, a handoff request) to the worker's stdin, every one with a `priority` (`now` to cut in at the next tool boundary, `next` otherwise; a message without one merges into the running turn and drops its remaining tool calls, SPIKE.md §6), and reads every assistant message, tool use, tool result, usage and the final `result` from its stdout. On the same pipes fleetd is the host for the control protocol: it sends `initialize` with the wire `PreToolUse` hook registration, answers each `hook_callback` with the policy verdict (holding the answer while the task is held, §5), records the `fleet_*` stub calls from those callbacks, and sends `interrupt` when the stop sequence needs it (§4). The process is the correlation; nothing is leased or matched.

**Dispatch to the hub is polled and leased.** The hub mod polls `poll_work` once a second from `$.clock.every` (the socket round trip measured 26 ms). Each event is returned once with a lease of `policy.json`'s length and is re-dispatched when the lease expires without an `ack`; a hot reload or a hub respawn therefore loses nothing and duplicates nothing that was acknowledged. The mod acks a `haiku_call` with its text, a `judge_spawn` once `register_agent` is done (the verdict arrives later through the `fleet_verdict` tool and `turn_complete`), and a `cancel` once the agent is stopped or marked for warden denial (§4).

**Messaging is mod-provided throughout.** No model in the fleet uses the built-in SendMessage or ListAgents for fleet traffic: the chat allowlist denies both, workers get `fleet_*` stubs, and every message is a fleetd record. Local workers are resumed on stdin; nothing in v1 is resumed by `$.session.send`.

## 11a. How things get launched

| What | Launched by | Mechanism | Lifetime |
|---|---|---|---|
| fleetd | systemd user unit (`fleetd.service`), or the client mod on `session.start` when the socket is dead: `$.process.run(["setsid", "node", "fleetd.js", "--daemon"])`, the child detaching and the parent exiting at once | detached daemon; takes an exclusive `flock` on `~/.cache/fleet/fleetd.lock` before listening, so two chat sessions starting it at once get one daemon; `--daemon` redirects its stdio to its log, so `$.process.run` sees EOF | until stopped |
| hub session | fleetd, from a trusted directory, with the launch line below, wrapped in `systemd-run --user --scope` so the hub is in its own cgroup and survives a fleetd restart (§15 verifies this under the unit). It takes the id from the launch output (`backgrounded · <id> · ...`), falling back to the newest `claude agents --json` entry with that name, and uses only the stored id from then on. Health from the hub's socket heartbeat | Claude Code's own background-session manager, not a child of fleetd | On heartbeat loss: `claude stop <id>`, then a bare `claude --bg --resume <full uuid>`, which restores the saved flags. In-flight judge runs die with it; their events are re-dispatched when the lease expires. A fleet upgrade stops and removes the old hub (`claude stop`, `claude rm`) and launches a fresh one with the new release paths, since a resume would restore the old ones. `claude respawn` is only for a Claude Code upgrade, where the paths do not change |
| Haiku call / judge run | hub mod, on a leased `haiku_call` or `judge_spawn` event | `$.model.complete` (tool-less) or `register_spawn` then `$.agent.spawn({ subagentType: "fleet:<type>", prompt, name, cwd })` with `background: true`; spawn resolves at once and the mod registers the `agentId`; the verdict arrives through `fleet_verdict` and the run's end on `turn.complete` | one call or one subagent run |
| local worker | fleetd | a `claude -p` child inside bubblewrap with the launch line below, cwd the worktree, stream-json on its stdin and stdout, fleetd as the control-protocol host; a replacement session from the handoff at the context threshold (§7), after a park whose process is gone, and for every attempt that was running or parked when fleetd last stopped (no attempt consumed, §3). Workers are fleetd's children and die with it | one task attempt, possibly several sessions |
| merge, land and bootstrap scripts | fleetd; land only on the user's approval | fleetd child process, output to a report file; tests inside the sandbox, bootstrap inside the sandbox with network | one run |
| Claude worker | later phase (§12b) | | |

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

`--tools ""` stays only if §15 confirms it leaves the pool intact. `--setting-sources ""` and `--strict-mcp-config` keep the user's settings hooks, installed plugins and MCP servers out of the hub, pending the §15 check that they do and that OAuth still works; `--bare` and `--restricted` are unsuitable (the first forces API-key auth, the second confines file tools to the working directories). `hub-mcp.json` is `{}` in v1: the hub's tools are mod-registered and no hub agent type declares an MCP server; whether a plugin manifest's servers load under `--strict-mcp-config` is a §15 item for when one does. The environment goes in `--settings` `env` rather than fleetd's process environment, because a bare `--resume` restores saved flags and the hub is not fleetd's child.

A plugin cannot start a teammate (`isTeammate` is pinned to the Agent tool's own call), which is one more reason the hub is a session of its own rather than an agent inside one.

Local worker launch line (inside fleetd's bubblewrap line, §6 Sandbox, with cwd `<worktree>`):

```
ANTHROPIC_BASE_URL=http://127.0.0.1:11434 ANTHROPIC_API_KEY=local \
ANTHROPIC_CUSTOM_HEADERS="X-Conversation-Id: <conversation id>" \
CLAUDE_CODE_MAX_CONTEXT_TOKENS=<model n_ctx> CLAUDE_CONFIG_DIR=~/.cache/fleet/workers/<task>/<attempt>/<session> \
API_TIMEOUT_MS=<well above the longest queued prefill; name verified in §15> \
CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 CLAUDE_CODE_DISABLE_BUNDLED_SKILLS=1 \
CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 CLAUDE_CODE_DISABLE_CLAUDE_MDS=1 \
CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS=1 CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1 \
claude -p \
  --setting-sources "" \
  --model <model id as the endpoint lists it> \
  --system-prompt-file <built by fleetd from the type> \
  --tools <the type's tools> --permission-mode dontAsk --max-turns <budget> --effort <quirks> \
  --plugin-dir ~/.local/share/fleet/<version>/mod \
  --mcp-config <type's servers, if any> --strict-mcp-config \
  --settings '{
    "attribution": false, "totalTokensReminder": "off",
    "pluginConfigs": {
      "fleet": { "options": { "role": "worker", "task": "<task>", "attempt": <n> } }
    }
  }' \
  --input-format stream-json --output-format stream-json --include-partial-messages --verbose
```

No `--bare`: it disables the wire hooks and the `--plugin-dir` plugins' hooks alike (SPIKE.md §6). No warden and no socket: the wire hook is the policy point and the worker mod's tools are stubs (§6). The credential story is the empty per-session `CLAUDE_CONFIG_DIR`, so there is no OAuth to find and the filler `ANTHROPIC_API_KEY` is used (`apiKeySource: ANTHROPIC_API_KEY`, verified); `--setting-sources ""` and `--strict-mcp-config` keep the user's settings, installed plugins and MCP servers out (verified: only the `--plugin-dir` plugins and the built-ins load, and only the `--tools` list is offered); the sandbox's tmpfs home covers the rest. The two extra `CLAUDE_CODE_DISABLE_*` variables and the `attribution` and `totalTokensReminder` settings strip the built-in plugins' and engine's remaining prompt sections: measured 2026-10-10 on 2.1.296 in a separate session, this line's prefix is 63 tokens above the `--bare` equivalent while keeping every hook (measured with the warden loaded as well; dropping it cannot add tokens). fleetd sends `initialize` with the `PreToolUse` registration (`timeout: 2147483`) as the first stdin frame. The model id must be one the endpoint's `/v1/models` lists; the engine logs `unrecognized_model` for any non-Anthropic name and proceeds when the endpoint serves it. A replacement session (§7) is the same line with a fresh `CLAUDE_CONFIG_DIR` and conversation id; `--resume` is never used.

## 12. Config (`~/.config/fleet/`)

- `endpoints.json`: `{ name, base_url, api: anthropic | claude-code, discovery: static | dynamic, models: [{ id, slots?, max_parallel?, max_total, speed_class, quality_class, roles[], quirks{}, token_weight? }] }`. Every worker is `claude -p`, which speaks only the Anthropic Messages API, so `anthropic` is the one API a worker endpoint can have; `claude-code` is the hub's engine, which fleetd never calls and which has no `base_url`. `slots` only for an endpoint that does not publish its own; llama-router's residency and slot counts come from `/router` and each instance (§5), and `max_parallel` defaults to `total_slots - 1` (§5). Discovery fills context length, max output, reasoning levels, tool support; config adds the rest. Live in v1 for the `claude-code` endpoint: `rate { rpm?, tpm? }`, `budget { windows: [{ span_s, weighted_tokens }], usd_per_day? }`, `pacing { base_ms, max_ms ≤ 5000 }`, per-model `token_weight`. Later-phase fields, reserved now: `key_ref`, `access: key | oauth | free`, `refresh_s` for a dynamic model list.
- `agents/<type>.json`: `{ name, model: endpoint/id, system_prompt_file, tools[], bash_prefixes[], diagnostics?: true, network?: true, home_binds?: [{ path, writable? }], mcp: ["server:tool"], skills[], effort, active_ms?, scope: project | global, local_equivalent?: <type> }`. fleetd watches the directory and bumps the registry version the hub polls (§11).
- `skills/<name>.md` for local workers.
- `loops.json`: detection thresholds. `merge.json`: per repo, the test command, the bootstrap command and its writable cache paths (§4 Bootstrap), the integration branch and the land target branch.
- `policy.json`: the aged-approval wake threshold, attachment expiry in missed poll intervals, the registration wait (2 s), the hub event lease length and re-dispatch limit, the handoff threshold in tokens of context remaining (2500 to start), the handoff word budget (1000 to start), the oversized-tool-result cap (§7), the stop sequence's ignored-deny count before `SIGTERM` (§4), the task defaults (`max_attempts` 2, `test_rounds` 3, `review_rounds` 3, `active_ms` 45 min, `priority`), `retention_days` for artifacts and `stale_days` for pipelines (§4 Cleanup), and `haiku.input_tokens` (§7). There are no ask timeouts (§6). The user expects to tune the handoff knobs after use.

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
    .claude-plugin/plugin.json   userConfig: role, fleetd socket (client and hub), task and attempt (worker)
    hooks/hooks.json, hooks/register.ts, hooks/*.ts
    types/index.d.ts   $.state contract
    *.test.ts          run with `claude plugin test mod/`
  mod-warden/            the sibling warden plugin, hub only: tool.check that forwards fleet-spawned agents' calls to fleetd
    .claude-plugin/plugin.json   userConfig: fleetd socket
    hooks/register.ts, *.test.ts
  fleetd/              Node 22 daemon
    src/               scheduler and routing rules, policy evaluator, store, worker launcher, control-protocol host and stream-json reader, socket, sandbox, commits and snapshots, merge, land, bootstrap and cleanup runner
    test/
  config.example/      endpoints.json, agents/, skills/, loops.json, merge.json, policy.json
  systemd/fleetd.service
```

`mod/types/index.d.ts` is ours: the mod's own `$.state` contract. `*/.claude-plugin/types/` is the engine's, laid on each load and never edited.

- The mod is developed from the repo with `--plugin-dir mod/` on a dev hub (`fleet-hub-dev`, its own fleetd socket) and a chat session, so edits hot-reload in both; the production hub runs a pinned release copy. Validate with `claude plugin validate mod/` and type-check with `tsc -p mod/` once the engine has laid its types beside it.
- Mod behaviour is tested with `claude plugin test`: the allowlist guard and its `/fleet on|off` switch, the warden's forwarding and verdict application, the worker stubs and `tool.describe`, `session.send` and `session.receive` handling, the pane under `terminal` and `desktop`.
- fleetd is tested with Node's test runner against an in-memory SQLite, a fake router that mimics `/v1/models`, `/router`, `/status`, per-instance `/props` and `/slots` and streaming `/v1/messages`, including residency changes and swap latency, and a fake `claude` that speaks stream-json and the control protocol on its pipes, so the launcher, the reader, the wire hook with holds, parking and replacement, the policy evaluator and the routing rules run without the engine or the GPU.
- End to end: the §14 spike, then one real feature through the full phase pipeline on a scratch repo.

## 12b. Later phases

- **Parkable Claude workers**: hub subagents that run implement-style tasks on Anthropic models. Deferred with everything only they need: `register_send` and `match_send`, resume by `$.session.send({ to: { agentId } })`, the hub's `session.receive` matching of deliveries to pending sends, the pending-send checks in the SendMessage guard, a `turn_complete { handoff }` resume fallback, handoffs from `$.session.messages({ agentId })`, the Bash sandbox-wrapper rewrite in the warden's `tool.call` and its ordering against `tool.check`, whether `$.agent.spawn`'s `cwd` sets Bash's cwd, and `AgentSpec.skills` and `disallowedTools` for workers. The `agentId` correlation and the warden stay, since judges use them now.
- A cloud messaging platform client (Discord, Telegram or another) for digests, answers and approvals, owner-only.
- Spec drafting support for the chat (v2): what the chat and the user need beyond `fleet_assign` to draft a spec and acceptance well, such as templates, a read-only explorer task over the project, or a spec review by the project judge before tests start.
- More endpoints: budgeted paid APIs, endpoints with a dynamic free-model list and changing access, third-party endpoints speaking the Anthropic API. Their keys reach the hub through a settings file named on the launch line (§8). The rate, budget and pacing levers built for the `claude-code` endpoint in v1 extend to them, and they get `X-Conversation-Id` like the local endpoint.
- `claude -p --resume` for a parked worker, if re-prefilling from a handoff turns out to lose too much; v1 is replacement-only (§6).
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
- `$.process.spawn` children die on hot reload; fleetd is daemonized and reconnected over `socketPath`, runs every long git operation itself, and owns the worker processes. Nothing is pushed to the hub: it polls.
- `$.store` is 4 MiB total; `$.fs` 4 MiB per file, no append. Hence SQLite.
- Tools cannot be hidden from a model, only denied and re-described; `agent.offer` hides fleet agent types from the Agent tool.
- `tool.check` answers allow/deny per call; `AskUserQuestion`-class tools cannot be dismissed by a hook.
- A detached background session has no one at its surface: an `ask` that reaches the dialog blocks that call until someone attaches, while timers and other work continue. The hub never lets one reach it.
- `session.receive` can `{ consumed }` a delivery so it never reaches the model; `$.process.spawn` can keep a child for the session's life and stream its output, but the child dies on hot reload.
- A plugin's own hooks are skipped on every event its own code raised, including the whole loop of a worker it spawned (`re-entry ... origin fleet` in the debug log). Another plugin's hooks run there as `nested in <plugin>` with `next.origin` naming it. A worker the main loop spawns through the Agent tool is seen by every plugin's hooks, with `origin.plugin: 'engine'` and `agentId` set.
- A `--bg` session loads the user's installed plugins and runs their hooks unless excluded (§11a).
- `$.tool.call` ignores a supplied `tool_use_id`; `$.agent.spawn` is an `Agent` tool call; `$.session.send` is a `SendMessage` tool call. All three pass through `tool.check`.
- `--bg` ignores `--session-id`; `--resume` with flags or a short id starts a copy.
- A `-p` process reads its turns from stdin and its hook answers from the same host, so it cannot outlive that host: local workers die with fleetd and are replaced from their handoffs (§11a).

## 14. Spike (done 2026-10-09)

All four items ran against the real engine and the real endpoint; results and numbers are in SPIKE.md. The spike code stays in `mod/`, `mod-warden/` and `fleetd/` as the starting point for the real implementation.

## 15. Open questions

To verify against the engine at the start of the step that needs it (§16). Items that only parkable Claude workers need moved to §12b on 2026-10-11.

Hub items, verified at the start of §16 step 3:

- Whether `--tools ""` leaves intact the pool agent `tools` lists draw from.
- Whether the engine exposes a stop for a spawned background agent (`$.agent.stop` or equivalent) and what `turn.complete` reports for it; until then the warden-deny fallback of §4 stands.
- Whether `AgentSpec.permissionMode` accepts `bypassPermissions` for read-only hub agents and no prompt ever reaches the hub under it.
- Hub isolation: whether `--setting-sources ""` with `--strict-mcp-config` keeps installed plugins, settings hooks and MCP servers out of the hub while OAuth keeps working, and whether built-in plugins (the spike hub ran `cc-plugin-agents-md` and `cc-plugin-diff`) need excluding too. Whether a plugin manifest's MCP servers load under `--strict-mcp-config`, for when a hub agent type declares one.
- Whether `--settings` `env` reaches the background session's environment early enough for `CLAUDE_CODE_*` variables read at startup, and is restored by a bare `--resume`.
- That a hub launched by fleetd under the systemd unit, wrapped in `systemd-run --user --scope`, behaves as the one the spike launched from a terminal, and survives a fleetd restart; the spike launched `claude --bg` from a terminal.
- `--max-turns` semantics across a resumed hub.
- That `claude stop` then a bare `--resume` is clean for a hub whose heartbeat stopped while the session was still running.
- The usage fields on `$.model.complete` results and `turn.complete`.
- `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` behaviour, and the variable that drops the Claude Code marker (`CLAUDE_CODE_ATTRIBUTION_HEADER` and `CLAUDE_CODE_SIMPLE` are the nearest candidates in this build).

Local worker items, verified at the start of §16 step 2 (the `--bare`, hook-allow-under-`dontAsk`, isolation-flag and wire-hook-timeout items were settled on 2026-10-10, SPIKE.md §6):

- The name of the engine's request timeout variable (`API_TIMEOUT_MS` is the candidate) and that the SDK does not retry under it before it fires.
- That the worker mod's `session.compact` hook can deny autocompaction, and that a `tool.call` hook can replace a tool's result after `next()` (ordering verified, replacement not).
- That a mod-registered tool with a stub handler is seen by the wire `PreToolUse` hook with its full input, so fleetd can record `fleet_*` calls from the `hook_callback`.
- On 2.1.296: `priority: "now"` on a stdin user message cancels at the tool boundary as the host repo measured on 2.1.251; the `interrupt` control request's behaviour and extra-turn cost.
- That `ANTHROPIC_CUSTOM_HEADERS` reaches llama-router, and that `CLAUDE_CODE_MAX_CONTEXT_TOKENS` is what the engine's context accounting keys on.
- That each Qwen model's tool calling works through llama.cpp's Anthropic handler with the engine's requests as sent (beta headers, `cache_control` blocks, thinking parameters, `tool_choice`), and what the engine does with a `count_tokens` answer from it.
- That stream-json carries full `tool_use` inputs and tool results, and the per-turn usage fields fleetd needs for the handoff threshold.
- The sandbox network route: that bubblewrap's `--unshare-net` leaves loopback up, and the forwarder from `127.0.0.1:11434` inside to llama-router's Unix socket; or `pasta` as the alternative. The bootstrap variant with network and writable caches.
- `$.prompt.submit` in the chat session while a turn is running or while the user has typed but not sent a prompt: queued, refused or interleaved. Digest delivery depends on it.

Outside this repo, on the router side: the `/status` shape (per-instance slot occupancy and phase, queue depth per model; no per-conversation reporting needed, §5); the allocation structure behind `/router`, which is moving from fixed GPU assignments to resource-based allocation and which fleetd reads only as residency; and KV-cache save and restore across swaps keyed on `X-Conversation-Id`. The `/status` route with `busy`, `queued`, `phase` and `reasoning_recoveries` that earlier revisions cited was Strata's, which answered on port 11434 on 2026-10-09; it is not llama-router's and `reasoning_recoveries` is gone from this design.

## 16. Implementation order

Each step ends with something runnable and tested before the next starts.

1. **fleetd core**: config loading (`endpoints.json`, `agents/*.json` with a registry version, `loops.json`, `merge.json`, `policy.json`), endpoint discovery and monitors, SQLite schema (tasks with root fields, attempts and sessions, deps, tool calls, hub events with lease state, asks, approvals and grants, attachments, observations, usage), task DAG and state machine including the judge gates and the parked-state resumes, the routing rules (template instantiation, retry and escalate, send-back, the ladder, steering), the policy evaluator (per-type allow, deny and needs-human; Bash policy; approval matching; the streak), socket API with the three request groups (client, hub, warden), lease protocol, protocol version, attachment liveness, daemon lock. Fake-endpoint tests.
2. **local workers and git: fleetd launcher and the mod worker role, together**, since a worker process runs nothing without its wire hook answered. First verify the §15 local worker items. fleetd: the bubblewrap line and the forwarder, the bootstrap variant, the `claude -p` launch line with the per-type `--system-prompt-file` (stable prefix first), `--tools` and `--mcp-config`, `X-Conversation-Id` per session, the control-protocol host (`initialize` with the hook registration, `hook_callback` answers from the evaluator with holds, `fleet_*` recording, `interrupt`), stream-json reader (tool calls into the log, usage, `result`, the oversized-result stub), stdin turns with priorities for the first prompt, resume after a park, the handoff request and the stop sequence, replacement sessions from handoffs including on startup, gate commits and attempt snapshots with `.gitignore` protection, merge, land, bootstrap and cleanup runners with recovery, the judge-phase test run, loop detection on write-tree hashes, active-time accounting from stream-json with queueing estimated and holds excluded, scheduler with holds, pause and stop, per-model limits with the slots-minus-one default and observations. Mod worker role: the three `fleet_*` stubs, `tool.describe`, the `session.compact` deny, the oversized-result `tool.call` writing to the artifact dir. Ends with one local task through tests ⇄ judge-tests stubbed by a fixed verdict.
3. **mod hub role and mod-warden**. First re-check the §13 facts on the installed version, then verify the §15 hub items. Hub: launch flags and isolation under `systemd-run --scope`, attach and heartbeat, `poll_work` with lease and ack, registry re-registration on version change, Anthropic executor (Haiku calls, judge spawns, cancel), mod-registered `fleet_*` and `fleet_git_*` tools, usage reporting and pacing, spawn and `agentId` registration, `session.receive` consumer. Warden: `check_call` forwarding with the registration wait, `Agent` and `SendMessage` rules, engine-origin agent deny, pacing delay.
4. **mod, client role**: `/fleet on|off` with the per-project memory, allowlist guard, `prompt.compose` and `tool.describe`, `fleet_*` tools with the `fleet_assign` schema, attach with cwd mapped through the common git dir, detach, re-attach on `/clear`, `session.compact` hook, wake polling and digest handling.
5. **UI**: band with the mode, `/fleet` pane and task detail with stale markers, commands (approve with scope, deny, grants, land, retry and gc among them), toasts.
6. **Launchers**: fleetd systemd unit with `KillMode` left default and the hub in its own scope, in-mod fallback from the pinned install, release copy for the production hub and fleetd, hub launch with the stored id, resume, upgrade as a fresh hub, `config.example/`.
7. **End to end**: one real feature through the phase pipeline on a scratch repo, then the first real task.
