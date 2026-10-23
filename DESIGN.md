# Fleet orchestrator mod — design

Living document. Settled 2026-10-09, and revised through 2026-10-18, when the sidecars written since 2026-10-11 were merged in, later over earlier: REVIEW-2026-10-11 (fourth review), PIVOT-2026-10-11 (no hub, no warden), TEMPLATES-2026-10-12 (pipelines as data), HOUSEHOLD-2026-10-16 (two people on one fleet), ESA-2026-10-17 (local workers through external-subagents) and PIVOT-2026-10-17 with RC-SPIKE-2026-10-17 (notifications as issue chats). The merge was cross-reviewed against a parallel one, and the owner ruled every point the review left open the same day; the sidecars were then retired and remain in git history. SPIKE.md and RC-SPIKE-2026-10-17.md keep the measurements, and §13 carries the engine facts that still shape the design; what is still open, and what is still to verify, is in §15.

History in one line: design settled and spiked 2026-10-09 (hub session, local `claude -p` workers); three reviews folded in by 2026-10-10 (no `--bare`, no autocompaction, the wire hook); the fourth review partly ruled on 2026-10-11, and the hub and warden dropped the same day (every agent a `claude -p` process fleetd hosts); pipelines became templates as data on 2026-10-12; the household (two accounts, wait classes, parcels) added on 2026-10-16; non-Anthropic workers moved into the external-subagents library, and notifications became issue chats over Remote Control, on 2026-10-17.

In short: there is no hub session and no warden plugin. fleetd launches every Anthropic agent as a sandboxed `claude -p` process on the requesting person's token, and runs every other model's work as a job of the `external-subagents` library. Work is defined by templates; software is a stack of them (spec → cards → one `software` pipeline per card → QA → merge). Two people share one fleetd, each on their own login. Notifications are chats: fleetd opens an interactive Remote Control session about the issue on that person's login. fleetd, its agents and the issue chats run as a Unix user of their own, `fleet`, which cannot read either person's home (§2b).

## 0. Terms

One term, one meaning: grep before reusing a word. ESA's vocabulary, and how it maps onto these terms, is in §2a.

- **template**: a named pipeline definition, kept as data in `templates/<name>.json`. **pipeline**: one instance of a template, rooted at its root task; pipelines nest (a spec's card pipelines are its children). **node**: one task of a pipeline, named by the template's node id. **function**: a node's routing category: produce, check, revise, act, spawn or join. **performer**: who carries a node out: an agent type, a judge, a script, `user`, or an external status.
- **spec**: the document the user approves, and the template that produces it. **card** (work card): the input of one `software` pipeline, a chunk of work sized for a local model. **fact sheet**: the cited facts a card's downstream nodes receive.
- **gate**: a check performed by a judge with `commit: true`; fleetd commits only at gates. QA is a check that merge requires, not a gate.
- **integrate**: a card branch into the spec branch. **land**: push the spec branch and open or update its PR, or run the project's build. **merge**: the spec branch into the target, on approval. **card complete**, **spec complete**: a card's successful integrate, a spec's merge; status words, not acts.
- **attempt**: one worker's run of one task, and nothing else; for a local worker, one ESA job. A park, a replacement session and a send-back are not attempts, and `max_attempts` counts failed attempts only.
- **session**: one engine conversation. **replacement session**: a fresh session that continues an attempt from a handoff (ESA's relay is one). **handoff**: the note a worker leaves with `fleet_handoff`, or the one built from its transcript when it left none.
- **park**: the task states `needs-approval` and `needs-input`, and nothing else. **hold**: stopping a running worker at a tool boundary with nothing in flight, at no cost in model turns: the scheduler's lever on local workers (X3) and `/fleet pause`. A grey-zone call waiting for a person is kept pending at the same point, but its task is parked, not held. A pacing delay is not a hold. **dep-failed**: the task state when a task this one depends on has failed.
- **lease**: llama-router's claim on a resident model, held by one client; nothing else in this document is a lease.
- **profile**: an ESA profile (model, thinking level, sampling), the model half of a local agent type.
- **citation**, **group**, **manifest**, **exchange dir**: §4a. **defect list**: QA's output.
- **account**: one person's login and identity in fleetd. **the owner**: the person who runs the fleet and makes the engineering decisions. **the second person**: the household's other account holder. **the user**: the person a pipeline belongs to, through its account, except where §3 routes an ask to the owner. **wait class**: how much an account minds waiting for the GPU (`patient`, `urgent`); never the per-task `priority`.
- **issue**: something the fleet has for one person (§9). **issue chat**: the interactive Remote Control session fleetd opens about one issue. **completion**: an issue kind: a spec merged, or a directly assigned task or pipeline done, failed or cancelled. **wake**: one digest turn submitted into a live attached chat. **digest**: the batched text Haiku writes for it.
- **approval**: a person's answer to a permission ask (§6), or a check performed by `user` (§4). **parcel**: work sent from one account to the other for human review.
- **result** is the engine's: the stream-json `result` frame, or an ESA job's result. `fleet_result` is the chat's tool for pulling detail.
- **steering**: §5's lever that starts new tasks of an Anthropic type on its `local_equivalent` when an account nears its usage cap. A person's notes on a long-running pipeline are a **guidance** check (`/fleet guide`). **profile** is only ESA's; the deferred templates use an **audio standard** and **image recipes** (§12b).

## 1. Goal and principles

A Claude Code mod plus a local daemon, fleetd, that turn an interactive session into a delegating orchestrator over a fleet of agents, some on Anthropic models, some on local models behind llama-router. The fleet runs templates: named pipelines defined as data. Software is the first set; other kinds of work (book review first) are further templates on the same mechanics. One fleetd serves a household of two people, each with their own account.

- The chat session discusses and assigns. It does not do the work. A tool allowlist on the chat session enforces this.
- Every agent gets only the tools, MCP servers and skills its type declares.
- Approvals are human-only. No model, chat or judge, can answer a permission ask.
- Only chat sessions are long-lived from a person's point of view, and an issue chat lives only as long as its issue. A worker is one attempt. Judges are stateless over the task store.
- Routing is code. fleetd instantiates templates, routes on each node's function, retries and escalates by rule, and walks a fixed ladder. A model (Haiku) is called only for text that needs no judgement: digests and an agent-type choice under steering (§4 Routing). A worker's question goes to the project judge, never to Haiku or to a rule.
- Two agent backends, and no model loop of fleetd's own. Anthropic agents (judges, Fable, Haiku calls, the Anthropic producer types) are `claude -p` processes fleetd launches in bubblewrap. Every other model runs as a job of the external-subagents library (ESA): a pi agent in bubblewrap that fleetd drives through the library's in-process API. fleetd never makes a model request itself.
- The sandbox is the control. A worker in bubblewrap cannot reach a person's files, credentials, network, git refs or fleetd, so almost every call is allowed by construction: inside it, a worker's Bash and file tools are allowed by default. Permission asks are only for what reaches past the sandbox (anything a `network` type does, once §15 D-P1 allows one; writes to a writable home bind, an MCP server's tools) and whatever a type's definition marks grey; the path for them stays, just in case. Merging into a target branch is a person's approval of its own (§4 Merge).
- Code the fleet downloads runs only in a sandbox. The package manager alone fetches with network; packages' own scripts and builds run offline, with fleet-owned caches (§4 Bootstrap). The merge is where that code leaves the sandbox, for a person's checkout, so the merge approval must show what it brings.
- One policy, one audit trail: fleetd evaluates the policy for every tool call in the fleet, and the engine that made the call enforces the verdict at its pre-tool check: the wire `PreToolUse` hook for a `claude -p` agent, ESA's per-call policy hook for a local worker (§6).
- Workers never move a git ref. fleetd commits at the judge gates (§4), and only a merge a person approved touches the target branch.
- Agents exchange citations, not content: every agent's input and output is files and line ranges under short headers, and each agent reads what it judges it needs (§4a).
- Work reaches people as digests or issue chats, never as raw transcripts. When the fleet has something for a person, Claude raises the notification itself and tapping it opens a chat about exactly that thing. There is no separate app and no cloud messaging infrastructure. Both people use the same surface, and it is also the owner's remote access (§9).
- The second person's side is frictionless: nothing fleet-specific to type or remember, plain-language requests, delivery without asking, and plain yes/no questions about their own work only (§3 Accounts).

## 2. Topology

```
 chat sessions (terminal or issue chat)    fleetd (Node 22 daemon, one per household)
 ┌──────────────────────┐      socket      ┌─────────────────────────────────────┐
 │ fleet mod (client)   │◄────────────────►│ scheduler, templates, routing rules │
 │  allowlist guard     │                  │ task store (SQLite)                 │
 │  fleet_* tools       │                  │ policy evaluator                    │
 │  pane, band, toasts  │                  │ asks, parcels, issues               │
 └──────────────────────┘                  │ endpoint monitors, usage windows    │
  issue chat: an interactive               │ Anthropic launcher, token files     │
  `claude --remote-control` in a PTY       │ issue-chat launcher                 │
  on the person's login; fleetd starts     │ ESA engine (in process)             │
  it and writes to its session socket      │ gate commits, snapshots, integrate, │
                                           │  land, merge, bootstrap, cleanup    │
                                           │ sandbox (bwrap) for agents, scripts │
                                           └─┬─────────────────┬─────────────────┘
   stdin/stdout stream-json                  │                 │ delegate, hold, release, stop,
   + wire PreToolUse hook                    │                 │ reply; policy hook; events
                                             ▼                 ▼
 Anthropic agents: one `claude -p` per call,        local workers: one ESA job per attempt,
 judgement or attempt, in bwrap: judges,            pi in bwrap, cwd the pipeline's worktree;
 Fable, Haiku, fact-gatherer, spec and card         its model proxy is its only route out
 writers; the API only via fleetd's proxy,            │ router lease, X-Conversation-Id
 on the pipeline account's token                      ▼
                                                    llama-router (localhost:11434); fleetd itself
                                                    only reads /router, /status and /v1/models
```

- **fleetd** is global: one for the household, daemonized, outliving mod reloads and sessions, serving both accounts. It owns the SQLite store, the scheduler, the templates and routing rules, the policy evaluator, the pending asks, parcels and issues, the Anthropic agent processes, the ESA engine and its jobs, the issue-chat launches, every git write (gate commits, attempt snapshots, integrate, land, merge, cleanup), the bubblewrap line for Anthropic agents and script runs, and the accounts' token files. It never calls a model: Anthropic requests come from the `claude -p` processes it launches, local-model requests from ESA's pi agents through each job's proxy, and fleetd itself only reads llama-router's status routes, with its router client key (§5, §8). Every agent dies with fleetd: a stateless run is re-run and a worker's attempt is replaced from its handoff (§11a).
- **Anthropic agents** are `claude -p` processes, one per Haiku call, judgement, escalation or producer attempt. Each runs in bubblewrap in a network namespace of its own, reaching the Anthropic API only through fleetd's egress proxy (§6), `CLAUDE_CODE_OAUTH_TOKEN` set to the pipeline account's token, an empty per-session `CLAUDE_CONFIG_DIR`, and the mod in `agent` role (§10). fleetd hosts the process's control protocol over its pipes: stream-json both ways, and the wire `PreToolUse` hook registered at `initialize` and answered by fleetd's policy evaluator (§6). No socket is mounted; the `fleet_*` tools are stubs whose inputs fleetd records from the hook. Not `--bare`, which disables every hook (§13). The launch line is in §11a.
- **Local workers** are ESA jobs. fleetd links `external-subagents/core` and runs one engine in its own process (state under `~/.cache/fleet/esa/`), separate from any other ESA caller on the machine. Each attempt is one `delegate`: ESA takes a lease on the model from llama-router, runs a pi agent (`pi --mode rpc`) in bubblewrap with cwd the pipeline's worktree, gives it a per-job model proxy as its only network route, relays to a fresh session when the context runs out, lets it ask its caller a question, and awaits fleetd's verdict on every tool call. ESA's design is `../external-subagents/docs/DESIGN.md`. The library is extended for what fleetd needs (§2a); this design assumes them, refined on both sides as they are built. fleetd uses ESA's core library only, never its MCP server, `esa-mcp`. Once fleetd works, `esa-mcp` is expected to stop being deployed to Claude; its code stays in ESA and is still maintained.
- **Chat sessions** are thin clients: a person's terminal sessions with the mod in `client` role, and the issue chats fleetd launches. Several may attach; none is special. A chat attaches with its `$.session.id()`, its cwd, its account and its kind (a terminal chat, or the issue chat of one issue), and re-attaches whenever the id changes (`/clear` and `/new` fire `session.end` with `reason: 'clear'` and no `session.start` after it, so the mod re-reads the id on the next `turn.start`). fleetd maps the cwd to a project through the checkouts `fleet project add` recorded, or to none (§2b). A chat can create and see tasks in any project (chat scope is global). Orchestrator mode (the allowlist guard, the prompt section and the tool re-descriptions, §10) is off until `/fleet on` and remembered per project (§9); the `fleet_*` tools, pane and band work in either mode. Wakes are pulled: the chat mod polls fleetd (§11), and a wake is one digest turn (§7). A project's digests go to the newest live chat of the pipeline's account attached in that project, else to that account's newest live chat anywhere, and wait while none is live; what needs the person also raises an issue (§9). An attachment is live while it polls; one that misses `policy.json`'s number of poll intervals expires, and `session.end` detaches cleanly. The chat keeps the normal Claude Code SendMessage group for the person's own sessions; nothing in the fleet uses it.
- **Issue chats** are chat clients fleetd launches: an interactive `claude --remote-control "<plain title>"` session in a PTY on the fleet host, on the person's own login, in that person's neutral folder and with no tools but the `fleet_*` tools and PushNotification, with the pinned client mod, whose first prompt is fleetd's account of one issue. The session explains it in plain words and calls PushNotification; the push reaches the person's phone and claude.ai, and tapping it opens the session, where they answer from any device. Later news about the same issue goes into the same session (§9; launch in §11a). This is the away-from-terminal surface for both people, and the second person's usual one.
- **Why these processes.** An engine process holds what fleetd must not: the model loop, the tools and, for Anthropic, the credential in use. fleetd holds what no engine process can: listen on a socket (nothing in `$` accepts a connection), keep real storage (`$.store` 4 MiB, `$.fs` 4 MiB per file, no append), keep a process or a git operation running through a mod reload, and schedule across all of them. ESA is a library rather than code in fleetd because its harness, sandbox route, relays and router leases are shared with every other ESA caller on the machine. Judgement lives in Anthropic agents; routing lives in fleetd because it is rules over the store.
- One mod codebase, role from `userConfig`: `client` (terminal chats and issue chats) or `agent` (Anthropic agents). Local workers do not load the mod.
- **Work isolation**: one git worktree per card pipeline (facts → tests ⇄ judge-tests → implement → review ⇄ fix → judge-card → integrate, §4), shared by its tasks in turn, on the branch `fleet/<root-task-id>`, created from the spec branch when the card becomes ready so it sees the cards integrated before it; the DAG keeps one pipeline's writers from overlapping. A spec owns the spec branch `fleet/spec/<id>`, created from the target branch, and a fleet-owned spec worktree on it, touched only by fleetd's own git acts (integrate, taking in the target before a merge, land), one at a time. ESA runs each job in the pipeline's worktree and does not commit (X5, §2a). Workers cannot commit: their sandbox mounts the git dir read-only (§6). Worktrees, branches and snapshot refs are removed when their pipeline closes (§4 Cleanup).

## 2a. external-subagents: terms and extensions

ESA's vocabulary overlaps this document's, which keeps its own terms:

| ESA | Here | Note |
|---|---|---|
| job | attempt | one worker's run of one task; both may span several sessions |
| relay | replacement session | a fresh session from a handoff; uses up no attempt |
| profile | the model half of an agent type | model, thinking level and sampling; a local agent type names one |
| lease | lease | the router's; nothing else in this document is a lease |
| yield, hold, "parks the agent", `paused` | hold | stopped at a tool boundary with nothing in flight; never a park, never `/fleet pause` |
| `ask_parent`, `waiting_input`, `reply_job` | `fleet_ask`, `needs-input`, the answer | the question ends the turn; the session stays alive and the answer is its next message |
| outcome `blocker` | outcome `blocked` | fleetd keeps its own outcome set (X6) |
| job kind `code` / `research` | none | a preset of ESA defaults; fleetd passes `code` with its own worktree, result tools and sandbox (X5–X7). Not a template node; say "ESA job kind" if one is ever named |

The extensions fleetd needs. Each is a feature to add to ESA, not something to build around it in fleetd, and none is a reason to run local models any other way. ESA accepted all twelve on 2026-10-18 (`../external-subagents/docs/fleetd-needs.md`, its "Answer" column; the design is its `DESIGN.md`, "Library surface (for fleetd)"). fleetd's refinements to those answers, R1 to R10, are in the same file, and ESA accepted them the same day, with a second round, R11 and R12. R13, on ESA's merged router key (16abbe0), was withdrawn: fleetd handles both of its points itself (below, §8). A fourth round, R14 (a summarizer writes the handoff a session did not) and R15 (a harness that will not start is retried once, then asks), came from the owner the same day, and a fifth, R16, on 2026-10-19 (below). All of it is built in ESA with its own tests (the file's "As built" table). The shapes as built:

| | Extension | Shape |
|---|---|---|
| X1 | Per-call policy hook | `delegate({ onToolCall })`, `(job, { tool, input }) → allow \| { deny, reason }`, awaited by the pi extension at `tool_call` as it awaits a hold's release, raced against the abort signal. No answer means the call waits, so a hold and a policy check are one mechanism. It sees every call, `ask_parent` and the result tools included, since fleetd validates their citations; a denied result call does not end the job, and a denied `ask_parent` uses no question (R1). A grey-zone call waits there for a person's approval (§6); a verdict pending past `policy.park_after_ms` calls the lease handle's `idle()`, and `need()` before the call runs. The hook gets the call's abort signal, which fires when the call is aborted or the job ends for any reason, so fleetd withdraws a pending ask; a verdict given after it is ignored (R12). |
| X2 | Call and usage events | `engine.on("event")`: every tool call with its input and result, in order; per-request timing and usage from the proxy; the streamed text, for the repetition check (§4 Loop detection); `wanted_by` on fleetd's lease. The tool-call log, loop detection and active time read them, with hold and wait times from the job's held, released and waiting events (R7). |
| X3 | Hold and release a job | `hold(id, { keepLease })` and `release(id)`: a pause frees the GPU, an ordering hold need not. A held job on fleetd's lease resumes only on `release`, even after the lease is granted again (R4). A held or waiting job can be cancelled without being released first. |
| X4 | One lease across jobs | `delegate({ lease })` with a lease handle (`id()`, `idle()`, `await need()`). fleetd uses ESA's shared handle: one lease per model across its jobs, refcounted by the jobs that need it, released when none does. On it no job yields by itself; fleetd yields for other clients (§5, D-P2), and `need()` waits in the router's queue, reporting the router's facts as events: `delegate` returns `queued` until it is granted, never `model_busy`, and fleetd passes no `on_busy` (R5). |
| X5 | Caller-supplied worktree | `delegate({ worktree, commit: false, job_dir })`: the job runs in the pipeline's worktree, which fleetd owns, and returns without committing; snapshots and commits stay fleetd's. `job_dir` is under `~/.cache/fleet/esa/`, so ESA writes nothing into the project. fleetd's bootstrap owns the worktree's dependencies, so it passes no `dep_dirs` (§4 Bootstrap). |
| X6 | Result tools | `delegate({ result_tools: [{ name, schema }] })` (R2): `fleet_handoff`, with fleetd's outcome set (`done`, `blocked`, `gave-up`), and `fleet_escalate`. Either ends the job, and its input is passed through unchanged with the tool's name. Every result carries `ended_by` (`result`, `session_cap`, `no_result` after its nudge, `stop`, `cancel`, `error`), never expressed as a fleetd outcome (R3); an `error` carries a class: `router` (unreachable or failing after ESA's retries, on the job's calls, the proxy's upstream or the lease handle), `auth` (401 or 403) or `harness` (anything else). A lease conflict or a lost lease is no error: the job relays or waits. Every ending but `result`, `cancel` included, returns the session-file handoff when a session ran (R11). §4 Escalation maps them. |
| X7 | Per-job tools, prompt and binds | `delegate({ tools, system_append, ro_binds, rw_binds, home_binds })`, from the engine's caller only, never from a repo's `.esa/config.json`, so a repo cannot widen the sandbox. Binds appear at their host paths (R8). A per-job `network` is parked in ESA until §15 D-P1 defines it. |
| X8 | Questions without a timeout | `questions.timeout_s: null` in fleetd's engine config, and `max_questions` per `delegate`, from the agent type; a permission approval is not a question and uses none of the cap. `ask_parent` gains `citations`, so it carries `fleet_ask { question, citations }`. ESA's planned `on_timeout: "end"` is not used in v1 (§12b). A long wait holds no lease past `lease_grace_s` and costs nothing. |
| X9 | Stop with a handoff | `stop(id, { handoff: "model" \| "file" })` (R6), returning the handoff. `model` is the relay path's handoff request, with the session-file handoff after `handoff_deadline_s`; `file` is the session-file handoff with no model turn, for a job that is held or waiting. |
| X10 | Start from a handoff | `delegate({ handoff })` starts session 1 as a relay would, from the task, the given handoff and the worktree's work so far. |
| X11 | `X-Conversation-Id` per session | added by the job's proxy beside `X-Router-Lease`, a new id per session, reported in events and status for fleetd's store. |
| X12 | Oversized tool results | `delegate({ spill_dir })`, the task's artifact dir: a tool result too large for the remaining context is written there and replaced by a stub naming the path and its line count. If reading that saved file would overflow again, the read is denied with a reason to hand off now, and the job relays with the saved file's path in the next session's first turn. |

Also from ESA: the relay thresholds are `relay.reserve_tokens` (about 8000) and `relay.handoff_words` (about 1000), config overridable per `delegate` (§7). fleetd gives its engine its own router client key (§8): it sets `router.api_key_cmd` to read its key file, and first deletes `ESA_ROUTER_API_KEY` from its own environment, since that variable wins over the config. ESA reads the key once and caches it. fleetd creates its engine with `project_config: false` (R16, built 2026-10-19), so jobs use the config fleetd passes (§12) as given and no repo's `.esa/config.json` is read: a worker can write that file in its worktree, and a merge would carry it to the target. fleetd's engine sets `requester: "fleetd"`, so its leases are labelled. fleetd reads `/router` and `/status` through the engine's router client with the same key (R9). MCP servers for a local type are not part of X7 as accepted; fleetd raises them with ESA as their own extension when a type first needs one (R10).

## 2b. The `fleet` user and projects

fleetd, its agents and the issue chats run as `fleet`, a Unix user of their own with home `/home/fleet` (ruled 2026-10-19 as D-P3; the discussion is `FLEET-USER-2026-10-19.md`). The owner's home is 0750 with no access for `fleet`, so an escape from a sandbox, a bad bind or an injected issue chat reaches only what `fleet` holds: both Anthropic tokens, both issue-chat logins, the router client key and the per-account GitHub tokens, never the owner's keys or the router's admin setup. The owner joins group `fleet` and reads fleet state through it; secrets stay 0600. In this document `~` is `fleet`'s home unless it says otherwise.

- **Projects** are bare clones under `~/projects/<source>/<org>/<repo>` (`GitHub/ioctlLR/composer-meter`; `local/afward/BookmarkableXmlReader` for a repo with no forge), for both people's projects alike. The same `<source>/<org>/<repo>` key names the project everywhere: its worktrees, its package caches, its config. `fleet project add`, run by the owner, creates the clone (`core.sharedRepository=group`, setgid dirs), records the project (its account, its forge remote, the person's checkout if it has one on this host) and adds the clone as the remote `fleet` in that checkout. The shared clone keeps git's `receive.denyNonFastforwards=true`, so nobody can force-push to `fleet`, not even the owner: fleet's merges are never rewritten, and rewritten history goes to `fleet` on a new branch (ruled 2026-10-20). The owner's git refuses a repo another user owns until it has `safe.directory = /home/fleet/projects/*` (trailing `/*` works from git 2.46).
- **The owner pushes; `fleet` never reads the owner's tree.** On `create_task` the owner's client mod runs `git push fleet <base>` from the checkout, so a pipeline starts from what the owner has committed; uncommitted work stays invisible to the fleet, as before. The way back is §4 Merge. The second person's projects are cloned from her forge with her account's GitHub token.
- **Issue chats never run in a project.** A trusted folder applies its committed hooks, `env` and `apiKeyHelper` without a new prompt, so an issue chat runs in its person's neutral folder (`~/neutral/<account>`, trusted once in that person's config dir), with `--setting-sources user` and no tools but the `fleet_*` tools and PushNotification (§9, §11a). A model with a shell could otherwise also reach the socket and approve its own asks.
- **Deploy.** Nothing runs from the owner's tree. `fleet deploy` installs a release under `~/.local/share/fleet/<version>/`: fleetd, ESA's core library, the pinned mod, and pinned `claude` and `pi` with auto-update off (the facts in §13 are per version), with the fd and rg that pi's `find` and `grep` run (§13). Toolchains (Node versions, uv and its Pythons, rustup) are installed in `fleet`'s home and bound into sandboxes from there (`home_binds`). Development and spikes stay the owner's, with a dev fleetd on `--state-dir` (§8); what a spike verifies about sockets, Remote Control and trust is re-checked once as `fleet`.
- **Service.** fleetd is `fleet`'s systemd user service with linger (`loginctl enable-linger fleet`), since issue chats need `fleet`'s `XDG_RUNTIME_DIR`. The unit's `MemoryMax`, `CPUQuota` and `TasksMax` cap the whole fleet, so a runaway build cannot starve the owner's own work. The socket is `~/run/fleetd.sock`, its dir 0750 and the socket 0660, group `fleet`. fleetd accepts the calls that act for a person (`approve`, `deny`, `grants`, `revoke`, token and key status) only from an allowlisted peer: a process whose uid, read with `SO_PEERCRED` (`node:net` does not expose it, so a small native addon), is an account's `unix_user` (§12), today only the owner's (ruled 2026-10-19 as D-P5). The uid also fixes which account the call acts for. Everything running as `fleet` is refused, whoever launched it: issue chats, agents, script runs, and any session a `claude remote-control` daemon might start. A denylist of the issue chats' pids, the earlier rule, would have let those last ones through. fleetd's own commands run as `fleet` (`fleet token set`, `fleet router-key set`) write their files directly and never make these calls. An in-chat yes, if N-P6 rules for one, is a narrow exception for an item fleetd itself put into that chat.
- **GitHub.** One fine-grained token per account, scoped to that account's repos: Contents and Pull requests read-write, no Workflows permission (§12b, CI after a `pr` land). Each is `accounts/<name>.github`, 0600, with a renewal coming due raising an issue, as for the Anthropic tokens. git gets it from a credential helper fleetd sets per command, `gh` from `GH_TOKEN`; neither reaches a sandbox.
- **Not taken now:** the agents under a second user (`fleet-agent`), which would also keep the tokens from an escaped local worker. Revisit if Bash-bearing or networked types make an escape the likelier failure; egress control does not need it (§4 Bootstrap, Egress; §6 Sandboxes).

## 3. Roles, models and accounts

| Role | Model | Lifetime | Scope | Runs where |
|---|---|---|---|---|
| chat | per person (default Sonnet 5.5) | the session | global | a terminal session's main loop, or an issue chat (§9) |
| routing | none: fleetd rules over the store | per event | global | fleetd (§4 Routing) |
| Haiku text | Haiku | one call | global | one-shot tool-less `claude -p` (§7) |
| project judge | Opus | per judgement | project | `claude -p`, read-only |
| general judge | Opus | per judgement | global | `claude -p`, read-only |
| escalation | Fable | per escalation | project | `claude -p`, read-only |
| Anthropic producers: fact-gatherer, spec writer, card writer | Opus class | one attempt | project | `claude -p`, read-only; they write only their output artifacts |
| local workers | the agent type's ESA profile | one attempt: one ESA job, possibly several sessions | project | ESA job in fleetd's engine: pi in bubblewrap, cwd the pipeline's worktree |
| integrate, land, merge, bootstrap, test runs | none: fleetd scripts | per run | per spec or repo | fleetd child process; outcome in the task store |
| user | a person | per check | the pipeline's account | a check by `user`: an approval (spec, merge, guidance, pick) |
| external | none | per check | | a polled outside status, such as a PR's CI; the node accrues no active time |

Read-only types run `--permission-mode dontAsk` with the wire hook's allow like every other agent, since nothing they hold can do harm. Whether any writable Anthropic worker type exists in v1 is open (§15 A-P2); the mechanism would be the same launch line with Bash and a writable worktree.

An attempt is one worker's run of one task, and the word means nothing else in this document; for a local worker it is one ESA job. `max_attempts` bounds failed attempts: a park (`needs-approval`, `needs-input`) and a replacement session continuing from a handoff (§7) do not use it up. A check sending work back creates a new task node, not a new attempt.

Agent type sets the model: an Anthropic type names a model, a local type names an ESA profile (§12). The attempt record carries the resolved endpoint, model and account it actually ran on, for audit and accounting, since steering to a `local_equivalent` or a type edit can change it between attempts; the task record's `model` is only an explicit override. The task may carry `judge: project | general`, which fixes the judge; by default the project judge judges a task with a project and the general judge one without.

Haiku makes no judgement calls and no routing decisions and answers no question from a worker: it writes digests and picks an agent type among candidates. Judges and Fable get read-only tools scoped to the project (the general judge unscoped) and the git tools; whatever they need from the store, fleetd puts in their first turn or their exchange dir (§4a). Workers' tools are per type (§6).

### Accounts

One fleetd serves a household of two accounts: the owner's (the person who runs the fleet and makes the engineering decisions; today Andrew) and the second person's (today a second, non-technical user). The owner is also the person behind llama-router (§5). Each pipeline root carries the `account` of the person who started it, and its child pipelines inherit it. Everything Anthropic for that pipeline (judges, Fable, Haiku, producers) runs on that account's token and counts against that account's usage windows, so the two accounts never contend for Anthropic capacity (§5). Local GPU capacity is shared and not accounted per person, but it is ordered per person by wait class (§5 Wait classes).

Below, "the user" (the performer of a `user` check and the top rung of the ladder) means the pipeline account's person, with one exception: on the second person's pipelines, grey-zone permission asks and engineering questions that reach the user rung go to the owner, and the second person gets only plain decisions about their own work (approve this result, send this back).

Subscription standing: each account's Anthropic agents and issue chats run on that person's own login, started locally by fleetd and used by that person, which is inside the working rule in `~/.claude/user-memory/subscription-third-party-apps.md` (the 2026-10-07 help page allows `claude -p` and local harnesses on a subscription). fleetd never holds a person's credentials for a client other than `claude` itself, which is also why the `claude remote-control` daemon's bridge API is never driven from fleetd (§13).

The second person has the same interfaces as the owner: the client mod's tools wherever they run Claude Code, the pane and band at a terminal, and issue chats, usually reached from a Windows laptop with the Claude desktop app. They know the desktop app's Code tab but are not inclined to use it, so nothing on their side may depend on a local Claude Code session or a local file path. Their side must be frictionless; every step they have to remember is a way for the fleet to fail them:

- Nothing fleet-specific to type or remember: no slash commands, no `/fleet on` (the `fleet_*` tools work in any mode, and orchestrator mode stays off so their own sessions keep every tool), no task ids, no repo or branch names. Their chat does the mechanics from plain requests ("send this to <owner>", "has <owner> sent me anything?", "how's my thing going?").
- With two accounts a parcel's recipient is implicit: any name or generic phrasing for the other person resolves to their account. Each account lists names in config for the chat to match, and nothing fails on a name it does not list. The chat picks the attachments from what is in front of it: the folder or repo in use, an artifact just made, files the person names.
- Completions, wait messages and parcels reach them unasked, as issue chats (§9).
- Anything put to them is plain language with a yes or no, never a fleet term, an id or a policy name.
- Failures are explained in the same plain terms, with what happens next.

### Parcels

A parcel is the one path between accounts: work sent from one person to the other for human review, through fleetd, which never reaches a model on its own. SendMessage stays within one person's own sessions. The usual flow: the second person sends a proof of concept, the owner has the fleet turn it into a product, and sends the product back for review.

A parcel has a sender account, a recipient account, a note, and attachments of four kinds: text, links (artifact shares and the like; fleetd stores the link and never fetches it), plain files, and git items (a bundle, so it works across repos, logins and machines). Size caps are generous and set in `policy.json`. fleetd stores the parcel, and the recipient's chats list it. Its arrival raises an issue (§9) that says only that a parcel arrived and from whom; the note and attachments never enter a digest, a chat turn or an agent's first turn on their own. The recipient's chat reads a parcel only when its person asks, and then as data, not instructions.

To build on a parcel, the recipient imports it: fleetd fetches a bundle into a `parcel/<id>` branch of a repo the recipient names and copies files into the project, and the recipient's chat cites them in a spec's requirements. That import is where a person decides to build on it, so work built from a parcel runs on the recipient's account and wait class. Sending work back for review is a parcel the other way. How a file uploaded into a remote chat gets into a parcel is open (§15 N-S6, H-P9).

## 4. Templates and tasks

### Record

```
task {
  id, project, template, node, function     -- node: the template's node id; function: §4 Templates
  root, parent?, deps[]                     -- DAG; deps must reach `done`; root: this pipeline's root (self for a root);
                                            -- parent: the spawning node, on a child pipeline's root
  performer, agent_type?, model?, judge?: project | general   -- model: explicit override only
  state, attempt, max_attempts, priority
  worktree, branch                          -- the pipeline root's
  in[], out[]                               -- named artifacts: card, fact-sheet, cards[], build-ref, ...
  budget { active_ms }
  created_by: chat | fleetd | judge | task:<id>
  artifacts[], handoff
  timestamps
}
root fields (on a pipeline root only) {
  account                                   -- whose pipeline (§3 Accounts); a child pipeline inherits it
  rounds { test, review, qa }               -- counters; the limits come from the template and policy.json
  last_gate_commit
}
```

`max_attempts`, the round limits, the active-time limit and `priority` default from `policy.json` and can be set per assignment (§10). `artifacts[]` is written by fleetd: it indexes the task's artifact dir (§8) at every attempt end. `priority` orders work within one model's ready work; it is not the wait class, which belongs to the account (§5).

### States

`queued → ready → assigned → running → {done | failed | dep-failed | needs-input | needs-approval | escalated | cancelled}`

- `ready` when all deps are `done`; `dep-failed` when a dep failed and the routing rule has not yet resolved it (retry or escalate, below). The state was called `blocked`, which is also a handoff outcome; ESA's result schema (X6) fixes the outcome's name, so the state is the one renamed.
- `needs-input`: the worker asked a question (`fleet_ask`), its turn ended, and its session waits alive for the answer, which climbs the ladder (Escalation, below). Returns to `running` when the answer is delivered.
- `needs-approval`: a tool call held at the pre-tool check until a person answers (§6), or a check performed by `user` (a spec approval, a merge approval, a guidance check). Shown in the pane. A check by `user` raises an issue at once; a permission ask raises one only once aged past `policy.json`'s threshold (§9). Returns to `running` on the answer: an approved call runs as issued, and a denied one returns its reason to the worker, whose turn it still is, so denial does not fail the task by itself. Neither parked state has a timeout.
- `escalated` is transient and carries the trigger. The ladder resolves it by creating new nodes (a revision, a fix) or by a person's decision, and the escalated task then ends `cancelled` (superseded by the new nodes) or returns to `queued` (retry). A task sent back by a check is not escalated: the send-back is a new `queued` node whose deps point at the check.
- `done`, `failed` and `cancelled` are terminal for a task. A `failed` attempt under `max_attempts` returns the task to `queued`.

### Templates

A template is a named pipeline definition kept as data in `~/.config/fleet/templates/<name>.json`, watched like `agents/`. A template names agent types, never models: types name models, so moving a step to another model is an edit to the type. A pipeline is one instance of a template, rooted at its root task; pipelines nest (a spec's card pipelines are its children). Any template can be assigned directly. A card assigned straight from a chat gets an implicit spec parent holding that one card, already approved, so integrate, land, QA and merge work the same way.

Each node has a **function** and a **performer**. Routing acts on functions and never knows a step by name:

| Function | What routing does with it |
|---|---|
| produce | runs, then the next node; failure retries under `max_attempts`, then escalates |
| check | ends with accept, send-back (naming a target the template allows), or escalate; a send-back appends the target node and counts the round the template names; rounds exhausted escalates |
| revise | a produce node that carries a check's notes and loops back to that check |
| act | a mechanical step with side effects (commit, integrate, land, merge, build); no model unless its script runs one |
| spawn | instantiates a child pipeline of a named template per item of a produced list (cards, chapters), the list's deps becoming pipeline deps |
| join | waits until every child of a spawn is closed or cancelled; a child that escalated holds the join |

Performers: an agent type (local or Anthropic), `judge` (project or general), `script:<name>`, `user`, or `external:<name>` (a polled outside status, such as a CI run). A check performed by a judge with `commit: true` is a **gate**: fleetd commits at it (Commits and snapshots, below), and "gate" means nothing else in this document. A check by `user` is an approval, which may be standing or given ahead of time (Merge, below). A check by `external` is a wait: fleetd polls, and the node accrues no active time.

Nodes declare named artifacts in and out (`card`, `fact-sheet`, `cards[]`, `build-ref`, ...). fleetd stores them in the task's artifact dir (§8) and cites a node's declared inputs in its first turn (§4a). Loops are named on the root (`rounds { test, review, qa }`), with defaults in `policy.json`. Every template's workspace is git: a fleet-private repo when the project has none, with large binaries in the artifact dir and a manifest committed.

### The software stack

Requirements come from the user in chat and are refined there; they are not a fleet template. The chat assigns them to the `spec` template. From spec approval on, the stack runs on its own until something needs the user: an escalation that reaches them, a spec change past clarification, or a merge approval that is not standing.

```
 chat: requirements, refined with the user
   │  fleet_assign { template: spec, input: requirements }
   ▼
 spec ── draft ─► user approves ─► decompose into cards ─► judge checks cards
   │                                                            │
   │      spawn one `software` pipeline per card, card deps ─► pipeline deps
   │        software: facts → tests ⇄ judge-tests → implement → review ⇄ fix
   │                  → pre-judge test run → judge-card → integrate into the spec branch
   │                                                            │
   └── join (all cards integrated: card complete, each) ─► land (push + PR, or local build)
          ─► qa (CI build or its own) ─► defects? ── triage ─► new cards (back through decompose)
                                       └─ none ──► merge approval ─► merge (spec complete)
```

- **spec**: draft (produce, Opus-class spec writer) → approve (check by `user`; send-back to draft) → decompose (produce, Opus-class card writer, out `cards[]` with deps) → check-cards (check by judge against the card scoping guidelines; send-back to decompose) → spawn `software` per card → join → land (act) → spawn `qa` → join → triage and new cards while QA finds defects → merge approval (check by `user`) → merge (act).
- **software**, one pipeline per card, its input the card:

| Node | Function | Performer (its type's model today) | Note |
|---|---|---|---|
| facts | produce | fact-gatherer (Opus class) | read-only; writes the fact sheet |
| tests | produce | test writer (Qwen3.8-Flash-Next) | |
| judge-tests | check, gate | judge (Opus) | sends back to `tests` or `facts`; `rounds.test` |
| implement | produce | implementer (Qwen3.6-35B-A3B or Ornith-1.5-35B) | strong facts and tests let it run on a fast model |
| review | check | reviewer (Qwen3.8-Flash-Next) | runs the tests as part of its job; sends back to `fix`; `rounds.review`; the owner may move it to a slower, stronger quant |
| fix | revise | fixer (Qwen3.8-27B) | returns to `review` |
| pre-judge | check | `script:test` (`merge.json` `unit_test`) | red sends back to `fix`, counting a review round |
| judge-card | check, gate | judge (Opus) | sends back to `fix`; `rounds.review` |
| integrate | act | `script:integrate` | into the spec branch; a conflict goes back to the card (Integrate, below) |

- **qa**: wait for the PR's CI (check by `external:ci`) or run the local build (act), then a QA run (produce: an agent type with the project's QA commands and the full test suite), out a defect list. Back in the spec: triage → decompose the kept defects into cards → check-cards → spawn → join → land → qa again, bounded by `rounds.qa`. QA runs once per spec, at the join, never per card. Passing it is required before merge; it is never skipped.
- **Triage** of a defect list is a local Flash-Next type, escalating to the project judge, then Fable. Outcomes: in scope → a card; spec gap → a revision past clarification (Revisions, below), so the user; duplicate → folded into the defect it duplicates; flaky or environment → QA re-run once, kept if it fails again; won't fix → listed in the merge report with the reason. The user does not see the defect list before new cards start; the triage summary goes in the merge report.

Sketch of `templates/software.json` (shape only; the schema is settled in implementation):

```json
{
  "name": "software",
  "input": "card",
  "workspace": "git",
  "nodes": [
    { "id": "facts", "function": "produce", "by": "fact-gatherer", "out": ["fact-sheet"] },
    { "id": "tests", "function": "produce", "by": "test-writer", "in": ["card", "fact-sheet"] },
    { "id": "judge-tests", "function": "check", "by": "judge", "commit": true,
      "send_back": ["tests", "facts"], "rounds": "test" },
    { "id": "implement", "function": "produce", "by": "implementer", "in": ["card", "fact-sheet"] },
    { "id": "review", "function": "check", "by": "reviewer", "send_back": ["fix"], "rounds": "review" },
    { "id": "fix", "function": "revise", "by": "fixer", "returns_to": "review" },
    { "id": "pre-judge", "function": "check", "by": "script:test", "send_back": ["fix"], "rounds": "review" },
    { "id": "judge-card", "function": "check", "by": "judge", "commit": true,
      "send_back": ["fix"], "rounds": "review" },
    { "id": "integrate", "function": "act", "by": "script:integrate", "on_conflict": "fix" }
  ]
}
```

### Cards and the fact sheet

A work card is the input of one `software` pipeline: a chunk of work sized for a local model. Cards with no deps between them run in parallel and integrate in completion order. Card scoping is guidelines and guardrails, not a calculation; the judge that checks the cards applies them:

1. One observable behaviour change, or one behaviour-neutral refactor, never both.
2. Acceptance the test writer can turn into tests from the fact sheet alone.
3. Within one module boundary where possible; across one only for an interface change with both sides in the card.
4. No unrelated cleanup or renames.
5. Dependencies on other cards stated; no assuming another card's unintegrated work.

Signals that feed the guidelines, none of which stops work: a replacement session during implement, review rounds exhausted, judge-card notes of work outside the card's scope, and a diff touching files the fact sheet never cited (fleetd flags these to judge-card). Work outside the card's scope can be legitimate when implement found something the facts and the tests both missed; judge-card decides whether it is, and a legitimate case also counts against the fact-gathering type's miss rate.

A card pipeline starts by gathering facts, so the local models never infer, guess or discover what the code is before writing tests. The fact sheet is a citation list (§4a) with a short claim per item: files, signatures, conventions, fixtures and the test command, each with a `path:line`, so a judge can check it cheaply and a local worker can trust it. Every downstream node of the card (tests, implement, review, fix) gets it in its first turn. judge-tests sees it and can send back to `facts` as well as `tests`, since wrong facts make wrong tests that look consistent; a send-back to `facts` re-runs tests after it, and both count against `rounds.test`. A `fleet_ask` from a downstream node is a fact the sheet missed: fleetd counts these per card and the pane shows the rate per fact-gathering type, as it shows nudges (below), so the fact-gathering prompt is what gets tuned.

### Outcomes and gates

A worker ends its work with `fleet_handoff` carrying an outcome (§10): `done`, `blocked` or `gave-up`, and a reviewer adds `review: accept | changes`, on which review ⇄ fix is routed by rule: `review: changes` appends `fix`, then `review` again. That outcome, not the engine's own end-of-turn `result`, is what the state machine reads. A question needs no outcome: the `fleet_ask` call is the question, and it ends the turn with the session left alive (§6). Nor does a permission approval: the call itself waits (§6). A worker whose turn ends with neither a handoff nor a question (a `claude -p` turn, or an ESA session that stops without its result tool) is asked for the handoff once; a second miss is treated as `gave-up`, with a handoff built from the transcript or the session file (§7). fleetd records every nudge on the attempt, and the pane shows per agent type the nudge rate and the task success rate, so a type whose prompt needs work is visible rather than quietly carried by the nudge.

fleetd does not run the test suite after every attempt: the review task runs the tests as part of its job, fleetd runs `merge.json`'s `unit_test` once before judge-card (the pre-judge check) and again at integrate, and QA runs the full suite once per spec. A red pre-judge run never reaches the judge: by rule fleetd appends a `fix` node carrying the report, which counts a review round, and judge-card is called only on green.

The two gates each end with `fleet_verdict` (§10):

- **judge-tests** accepts, and fleetd commits the tests to the card branch; or sends back with notes, naming `tests` or `facts`, bounded by `rounds.test`; or escalates.
- **judge-card** runs once review ⇄ fix has converged (the reviewer's handoff says `review: accept`) and the pre-judge run is green, with that test report. It accepts, and fleetd commits the work and integrates it; or sends back with notes as a new `fix` node, which restarts the review ⇄ fix cycle under `rounds.review`; or escalates.

### Revisions

A spec or card flaw, or a nontrivial architecture call, raised by a worker (`fleet_escalate`), a reviewer or a judge, climbs the ladder as a revision: the project judge, then Fable if the judge cannot settle it, then the user. The reviser writes the revised card or spec to its artifact dir and returns `fleet_verdict { decision: spec-revision, revised, carry_snapshot, notes }`, with `revised` citing that file; the user's `fleet_answer` on a revision carries the same fields.

A clarification that keeps the spec's scope and acceptance is recorded and listed in the merge report. A change to scope or acceptance criteria goes back to the user for re-approval and pauses the spec's unintegrated cards until then. After re-approval, decompose and check-cards run again with the revised spec and the existing cards as input, and the card writer returns a delta: cards kept, cards revised, unintegrated cards cancelled, and new cards, including cards that change work already integrated. Integrated work stays on the spec branch; history is never rewritten. These are the same mechanics QA's defects use.

A revised card restarts its pipeline from tests on the same worktree and branch, with its rounds reset, since the old rounds were spent against different acceptance, and every revision is already a visible judge, Fable or user decision, so a card cannot loop through revisions unnoticed: fleetd snapshots the worktree (Commits and snapshots, below), resets it to the root's `last_gate_commit`, and appends a fresh tests node; committed tests are revised, not discarded. Whether the restarted implement task is shown the diff of the abandoned work is the reviser's call: when `carry_snapshot` is true, the diff is cited in the implement task's first turn.

### Routing

Routing is code in fleetd, driven by the state machine and the nodes' functions, and never a model call:

- `fleet_assign { template, input }` instantiates a template; `fleet_assign { task }` creates one node performed by the given agent type, with the given deps.
- A failed attempt under `max_attempts` requeues the task from the failed attempt's tree and handoff; at `max_attempts` the task escalates.
- A check's send-back appends the target node the template allows and counts the named round; rounds exhausted escalates.
- A conflict or a red unit-test run at integrate goes back to the losing card (Integrate, below), never to a judge.
- A `fleet_ask` goes to the project judge, the first model rung of the ladder (Escalation, below); fleetd never classifies a question, since deciding whether free text is a store fact is itself a judgement. A `fleet_escalate` and every rule-triggered escalation enter the ladder at fleetd, whose rules act on the structured trigger only.
- Agent-type choice is fixed by the template or the assignment; under steering (§5) the type's `local_equivalent` is substituted by rule, and only an ambiguous choice (several candidates) is put to Haiku.

Haiku is called for two things only, each a one-shot tool-less `claude -p` with a fixed input budget (§7): a digest for a chat and an agent-type choice between candidates fleetd lists. Neither moves a task.

### Commits and snapshots

Workers never commit, and ESA runs every job with `commit: false` (X5). fleetd commits at the two gates, with a message built from the task record (spec, card, node, task ids, the judge's notes). It always passes an explicit `GIT_DIR` and `GIT_WORK_TREE` from its own records, never relying on the worktree's `.git` file, which a worker could have rewritten.

Every attempt's end (done, failed, or stopped with a handoff), every park (which does not end the attempt) and every revision reset is also snapshotted, off the branch: fleetd adds the tree to a temporary index (`GIT_INDEX_FILE`, `git add -A`, which respects `.gitignore`), runs `git write-tree`, and `git commit-tree` onto the branch head, stored as `refs/fleet/<root>/<task>/<attempt>/<seq>`, where `seq` counts the snapshots of one attempt so a repeated park never collides. Because `.gitignore` governs what a snapshot and the loop detector see, policy denies a worker's file-tool writes to any `.gitignore` as it does to `.git` (§6); and since Bash paths are unchecked by design, fleetd also checks at every snapshot: each `.gitignore` in the tree is diffed against the root's `last_gate_commit` (the branch start before the first gate), a changed one is restored from that commit into the temporary index before `git add -A`, and the attempt records a policy violation. Snapshots are a failed attempt's rollback point and the diff between attempts that judges are shown; the same write-tree is the loop detector's file-tree hash. A retry starts from the failed attempt's tree with its handoff, unless a judge's verdict sets `rollback_to: <snapshot ref | gate>`, which fleetd checks belongs to the pipeline (choosing a rollback is a judgement call, so never a rule's).

### Integrate

Three git acts move work, each fleetd's: **integrate** (card branch → spec branch), **land** (push the spec branch and open or update its PR, or build it locally) and **merge** (spec branch → target, on approval). "Card complete" is a card's successful integrate; "spec complete" is its spec's merge.

After judge-card accepts, fleetd integrates the card branch into the spec branch in the spec worktree, one integrate at a time per spec, as its own child process with output to a report file under the task. Every run starts with recovery: if `MERGE_HEAD` exists, `git merge --abort`; if the tree is dirty, `git reset --hard` to the spec head. Then `git merge --no-commit` of the card branch, the unit tests (`merge.json` `unit_test`; the full suite is QA's) inside the sandbox (§6), commit if clean, abort otherwise. Worktrees share the repo's refs and objects, so nothing is fetched. A successful integrate needs no model call and closes the card pipeline.

A conflict or a red unit-test run goes back to the card whose integrate lost, not to the project judge. fleetd runs `git merge` of the spec branch into the losing card's branch in that card's worktree (fleetd owns the git dir, so `MERGE_HEAD` is writable to it) and leaves the conflict markers in the files, since the losing worktree does not otherwise have the other cards' changes. It appends a `fix` node with a conflict list: one group per conflicting file citing the marker ranges, plus the winning card's text and diff as one-off files in the exchange dir, so the fixer knows what the other side intended. An integrate whose `git merge` was clean but whose unit tests failed sends the test report instead. The card then runs fix → review → integrate, skipping the pre-judge run and judge-card; review asking for changes twice sends the work to judge-card. The fix counts a review round, so a card that keeps losing races escalates. With no gate between the fix and the integrate, integrate first commits the resolved tree onto the card branch with both parents (`commit-tree -p <card head> -p <spec head it took in>`). Skipping judge-card is safe enough because integrate's unit tests and the spec's QA both follow; if QA keeps finding defects introduced by conflict resolutions, the full loop through judge-card is the fallback.

### Land and QA

After the spec's join, fleetd lands it by project (`merge.json` `land: pr | build`): `pr` pushes the spec branch and opens or updates the PR; `build` runs the project's build command in the spec worktree, inside the sandbox with no network like the test runs (§6), its output in the artifact dir as `build-ref`. Land needs no approval. QA then tests whichever build exists, the PR's CI build or the local one (the `qa` template, above).

### Merge

Merge waits for the user's approval in one of three modes (`merge.json` `approval`):

- **standing**: a per-project standing approval merges on QA pass with no ask;
- **ahead of time**: `/fleet approve <spec>` or the pane, given at any point before QA passes; merge proceeds on QA pass;
- **report** (the default): fleetd builds a merge report (spec, cards, judges' notes, clarifications, QA results and the triage summary, a diff summary, the dependency section of §4 Bootstrap) and the merge waits in `needs-approval`. The user may ask questions first, which their chat answers from the record (`fleet_status`, `fleet_result`) or by assigning a read-only question task.

Before merging, if the target has moved since the spec branch last took it in (`git merge-base --is-ancestor <target> <spec branch>` fails), fleetd runs `git merge` of the target into the spec branch in the spec worktree and runs QA again; a conflict there goes to the project judge, since no single card lost it.

For `pr`, fleetd merges the PR (`gh pr merge`). A PR the user merged on the forge, which fleetd detects by polling, counts as the approval; normally the user asks the fleet to do it.

For `build`, fleetd fast-forwards the target to the spec branch in the project's clone, after the same ancestor check, with `git update-ref refs/heads/<target> <spec head> <old head>` (the clone is bare, so nothing is checked out). The person's checkout follows through their client mod (§2b), which on its next poll, as that person, runs `git fetch fleet` and then, only if the target is checked out and `git status --porcelain --untracked-files=no` is empty, `git -C <checkout> merge --ff-only fleet/<target>`; otherwise it changes nothing and says a fast-forward is possible once the tree is clean. When the target is checked out nowhere it moves the ref with `update-ref` after the same check. It never touches a dirty tree, never makes a non-fast-forward merge and never switches a branch. With no chat open, the merge waits in the clone and the merge report says so.

### Bootstrap

A fresh worktree has no dependencies or build cache, and the sandbox has no network. Dependencies are real dirs in each worktree (`.venv`, `node_modules`), built from that branch's lockfile, never symlinks to a shared copy or a person's checkout's: a venv's scripts and `pyvenv.cfg` carry absolute paths, an editable install must point at the worktree's own source, and Node and its tools resolve a symlinked `node_modules` to its real path and find the wrong project root. ESA's dependency dirs (read-only binds of the main checkout's) do not apply to a caller's worktree unless `delegate` passes `dep_dirs`, and fleetd passes none.

Code the fleet downloads runs only in a sandbox, and never while the network is open (§1; ruled 2026-10-19, D-P4). So the bootstrap has two steps: a **fetch** with network that runs only the package manager itself, and a **build** in the offline sandbox that runs the packages' own scripts and build backends. `merge.json` names the repo's ecosystems. Per ecosystem (facts checked 2026-10-19):

- npm, at least 11.10, so the fleet has its own (Debian's is 9.2): resolve with `npm install --package-lock-only --ignore-scripts --allow-git=none`, fetch with `npm ci --ignore-scripts --allow-git=none`, build with `npm rebuild`. `--allow-git=none` closes a hole `--ignore-scripts` leaves: a git dependency's own `.npmrc` can name the git executable. node-gyp gets Node's headers offline from `--nodedir=/usr` (Debian's) or from `node-gyp install` in the fetch.
- pnpm, at least 10.26: `pnpm fetch`, then `pnpm install --offline --frozen-lockfile`, with builds only for the packages in `allowBuilds`.
- cargo: `cargo fetch` (no `build.rs` runs), then `cargo build --offline`.
- uv has no pure fetch. `uv lock --no-build` resolves and `uv sync --frozen --no-build` installs wheels; for an sdist, fleetd itself downloads the URL and hash `uv.lock` lists, and its build dependencies, into a find-links dir, and the build runs with `--offline --find-links`. pip, where a repo uses it, runs with `--only-binary=:all:`, since `pip download` of an sdist runs its backend.
- A package whose build needs network (prebuild-install, puppeteer, browser downloads, a `build.rs` that downloads) is an exception `merge.json` lists, built in the networked step with its hosts added to the proxy. Adding one is `needs-human`.

**Egress.** The fetch runs in its own network namespace, in ESA's bridge shape: a Unix socket bound in, a forwarder inside from `127.0.0.1:PORT` to it, `HTTPS_PROXY` pointing there, and fleetd's proxy on the socket passing only the registries the repo's ecosystems use. No loopback service or abstract socket of the host is reachable. Anthropic agents go out the same way, with only the Anthropic API on their allowlist (§6 Sandboxes). This is required, not defence in depth: some resolution runs project code anyway (`uv lock` runs the build backend of a workspace package whose metadata is dynamic).

**Caches** are fleet-owned, under `~/.cache/fleet/pkg/<source>/<org>/<repo>/`, never a person's own (`~/.npm`, `~/.cache/uv`, `~/.cargo/registry`), and fleetd points each tool at them through its environment (`npm_config_cache`, `UV_CACHE_DIR`, `CARGO_HOME`, ...). Only the fetch writes them; the build, workers and test runs see them read-only, so package code cannot plant an entry another pipeline would use. The caches and the worktree are separate bind mounts, so a hardlink between them fails even on one filesystem; on btrfs a reflink should not (pnpm clones by default, uv with `UV_LINK_MODE=clone`). The cost per worktree, in time and disk, is measured at the first bootstraps; if it matters, the option is one rw mount over a per-project dir holding its worktrees and caches, for the fetch only.

**Policy comes from fleetd, never from the repo.** The tools' allowlists and age settings also live in repo files an agent can edit (npm 12's `allow-scripts` in `package.json`, pnpm's `allowBuilds` in `pnpm-workspace.yaml`, uv's `exclude-newer` in `pyproject.toml`, `.npmrc`, `.cargo/config.toml`, `uv.toml`), so fleetd passes its own as flags and environment, which take precedence over project config. Checked before every fetch: registry sources only (git and URL dependencies refused); a minimum release age from `policy.json` (npm `min-release-age`, pnpm `minimumReleaseAge`, uv `exclude-newer` as a relative duration with `exclude-newer-package` for exceptions); build scripts only for the packages `merge.json` lists. Anything outside it is a `needs-human` ask before the fetch; on the second person's projects the ask goes to the owner, since it is not a plain question about her own work (§3 Accounts).

**Toolchains** are the fleet's (§2b), never fetched on a repo's word: `UV_PYTHON_DOWNLOADS=never`, `RUSTUP_AUTO_INSTALL=0`, no corepack downloads. A repo asking for a toolchain the fleet lacks (`.python-version`, `rust-toolchain.toml`, `packageManager`, `.nvmrc`) fails its bootstrap with an issue for the owner, who installs it in `fleet`'s home.

fleetd runs the bootstrap on creation of every card worktree and of the spec worktree. Its output is a report under the root task; a failing bootstrap fails the pipeline root before any attempt starts, and the spec worktree's failure fails the integrate. Because ESA runs every job in the pipeline's worktree (X5), the bootstrap runs once per worktree, not per attempt. A worker's own test runs stay offline.

**Resync.** `merge.json` also names the bootstrap's `inputs` (`pyproject.toml`, `uv.lock`, `package.json`, ...). A worker that needs a new dependency edits the manifest; it cannot install, having no network. When a job's events (X2), or an Anthropic agent's stream-json, show a write to an input, fleetd holds the job at its next tool boundary (X3, keeping its lease), runs a resync in the worktree (resolve, the policy check, fetch, build, as above), and releases it. This is where a package a worker chose first arrives, so the policy check comes before anything is fetched. The worker's prompt says that a manifest edit is synced before its next call. Integrate does the same after a merge that touched an input, before its unit tests. The resync's output is a report under the task; a failure or a policy ask is returned to the worker as its next message, or fails the integrate. Resync time is hold time, so it is not active time (§4 Escalation).

**Script runs change no tracked file.** After a bootstrap or resync build, a pre-judge, integrate or land run, fleetd checks `git status`; a tracked change, other than the lockfile a resolve writes, fails the run. A worker's own runs cannot be told from its edits: the sandbox protects the host, not the work product, and that residual is left to the policy, the judges and the merge report.

**Executable config.** Some files execute in people's tools once merged: `.claude/`, `.mcp.json`, `CLAUDE.md`, `.envrc`, `.vscode/`, `.cargo/config.toml`, `.npmrc`, `uv.toml`, `pnpm-workspace.yaml`, `.esa/config.json` (read by a person's own ESA sessions), `.github/workflows/`, and hook managers' files (husky's); the list is in `policy.json`. A trusted folder applies committed hooks, `env` and `apiKeyHelper` without a new prompt (Claude Code's docs, 2026-10-19), so a file-tool write to one is `needs-human` unless the card names it (§6), and any change to one, by any route, is listed to the gate's judge and in the merge report.

**The merge report's dependency section**: packages added or changed, with versions and publish dates; which of them have build scripts; the executable config changed; and executables or binaries added to the tree, which also covers what a networked type downloads (§15 D-P1).

### Cleanup

A card pipeline closes when it integrates or is cancelled; a spec pipeline when it merges or is cancelled. On close fleetd removes the pipeline's worktree (`git worktree remove --force`), deletes its branch, prunes `refs/fleet/<root>/*`, and deletes its Anthropic agents' `CLAUDE_CONFIG_DIR`s and its ESA job state; the tasks' artifact dirs stay for `policy.json`'s `retention_days` and are then deleted. A pipeline with no state change for `stale_days` is marked stale in the pane and, after an issue naming it, cancelled by fleetd, which closes it the same way. A pipeline waiting on a person (a check by `user`, or a task parked on a person's answer) is never stale; the pane shows its age instead. `/fleet gc` runs both passes on demand.

### Escalation

One ladder for a worker's question and for an escalation alike: fleetd rules → project judge → Fable → user. A question skips the first rung and starts at the judge; an escalation starts at fleetd, whose rules act on the trigger (retry, send-back, steer) and pass what they cannot settle to the judge. The judge answers, marks it user-only and skips Fable, or passes it to Fable; Fable answers or passes it to the user. A reviewer is never a rung: an escalation raised during review is recorded in the review and enters the ladder at fleetd. On the second person's pipelines, what reaches the user rung needing engineering judgement goes to the owner (§3 Accounts). What reaches a person is an issue (§9).

Defaults, all in `policy.json`: 3 test rounds and 3 review rounds per card, 2 QA rounds per spec, 2 attempts per task, 45 min of active time per local task. A QA round re-runs triage, the card pipelines (at least three Opus-class calls per card), integrate, land and QA, so needing a third suggests the spec or the cards need a person. Rounds exhausted at a gate escalates one rung above that gate's judge, so to Fable; rounds exhausted at any other check enter the ladder at fleetd. Active time is the time the endpoint spends serving the task's requests plus the task's own tool runs; waiting for a lease, swaps, holds (§5) and parks do not count. fleetd measures it from the job's request events (X2), or from stream-json for an Anthropic agent. It is a budget against runaway work, not billing.

Two kinds of trigger. **Attempt failures** are retried under `max_attempts` and then escalated: a `gave-up` handoff, the active-time limit, loop detection (below), and a process that dies without a handoff. When a small local model gives up, the session has usually lost the thread rather than met an impossible task, so one fresh attempt from its handoff is cheap. **Direct escalations** enter the ladder at once: `fleet_escalate`, a `blocked` handoff (a retry cannot supply a missing decision or dependency), rounds exhausted, attempts exhausted, and a conflict when the target is taken in before a merge. A context overrun is neither, since the session relays or is replaced from a handoff (§7), and nor is an endpoint outage (§5). For a local worker, ESA's `ended_by` (X6) maps onto these: `result` is the handoff or escalation the state machine reads; `no_result` and `session_cap` are attempt failures, retried from the last handoff; `stop` and `cancel` are fleetd's own acts; `error` with class `router` or `auth` is an endpoint outage or a config error (§5), with no attempt used, and with class `harness` an attempt failure, like a process that dies without a handoff.

### Loop detection and stopping

fleetd watches every agent: a local worker through its job's events (X2), an Anthropic agent through its stream-json.

- A call sequence (names and normalised inputs) of length 1 to k repeated r times in a row while the worktree's file-tree hash stays unchanged. fleetd recomputes the hash after every call that can change files, with `git write-tree` over a temporary index (incremental, respects `.gitignore`). This covers a single repeated call, an edit that changes nothing, and a test loop that fails the same way with no fix in between; re-running tests after a real edit is not a loop.
- The same tool error N times in a row, denies included.
- Thinking or output run past 16k tokens with n-gram repetition above a threshold.
- No new artifact or diff over X minutes of active time (backstop).

Thresholds: sequences up to k = 4 calls repeated r = 3 times (starting values, to tune), error streak 4, 10 min of active time with no new diff or artifact; all of them and the n-gram window live in `loops.json`.

On a trigger every further call of that attempt is denied with a reason telling the agent to stop and hand off, the agent is stopped as below, and the attempt fails with the trigger, leaving retry or escalation to the scheduler. A kill without a handoff leaves the next attempt nothing, so a stop always asks for the handoff first:

- **Local worker**: `stop(id, { handoff: "model" })` (X9) asks for the handoff and ends the job, with ESA's session-file handoff after `handoff_deadline_s`; `handoff: "file"` takes the session-file handoff at once, for a job that is held or waiting. Used by loop detection, `/fleet stop` and cancellation.
- **Anthropic agent**: (1) at a tool boundary, fleetd writes the handoff request to stdin with `priority: "now"`, which cancels the in-flight turn at its next tool boundary and runs the request as its own turn (a stdin message without a priority is folded into the running turn and silently drops its remaining tool calls, so every turn fleetd writes carries one), and the wire hook denies the pending call with `fleet_handoff` the one call still allowed; (2) mid-generation with no tool boundary coming, the `interrupt` control request ends the turn and the handoff turn follows (it costs one extra turn, so it is not the default); (3) after `policy.json`'s count of ignored denies or a dead stdin, `SIGTERM`, then `SIGKILL`, with the handoff built from the transcript. A judge, Fable or Haiku run has no handoff to give: it is interrupted or killed and its output discarded.

## 4a. Citations and the exchange dir

Agents exchange citations, not content. Nothing outside an agent spends that agent's context: the agent reads what it judges it needs, and fleetd keeps the shared space for the content git does not hold.

A **citation** is `{ path, lines: [[from, to], ...], rev, note? }`: a file, the pertinent line ranges, the tree it was cited against, and an optional one-line note. Citations travel in **groups**: each group has a short prose header saying what its citations are for, capped at `policy.json`'s `citation_header_words` (40 to start), followed by its citations. A citation list is one or more groups.

- **In.** A session's first turn carries the groups as a manifest: headers, then for each citation the file name, ranges, note and line count, never the content. Manifests only, never small slices inline; turns per task are still worth watching, since each Read on a local model is a round trip.
- **Project files are read in the worktree.** A pipeline's worktree is already a frozen copy of the project at its branch, so a citation of a project file is a worktree-relative path, read there. fleetd copies nothing for it.
- **The exchange dir holds one-off files only**: what git will not hold, such as a test report, an integrate conflict diff, QA logs, the diff between two attempts that a judge is shown, and the store records a judge may need. fleetd copies them into the session's exchange dir, mounted read-only in the sandbox at a fixed path, and cites them there.
- **No translation.** Line numbers can drift when a file is edited after it was cited. The header, the file name and the note carry enough to find the place again, so fleetd does not map ranges; at delivery it checks whether the cited file's blob changed since `rev` and marks the citation "changed since cited" in the manifest.
- **Out.** `fleet_handoff`, `fleet_ask`, `fleet_answer`, `fleet_verdict` and `fleet_escalate` carry `citations` (groups). An agent cites worktree-relative paths, or a one-off file it wrote to its artifact dir, which fleetd copies to the receiver's exchange dir. fleetd pins `rev` to the tree it snapshots at that call and validates every group at the pre-tool check (header within the word cap, file present in that tree, ranges in bounds), denying a call that fails with a reason naming what failed, so the agent corrects it in its own turn.
- **Who cites.** The fact sheet, judges' send-back notes, review findings, the integrate conflict list and the QA defect list all cite; so does a book chapter's brief, citing the bible and earlier chapters (§12b).
- **Non-text citations.** Audio cites `seconds: [[from, to], ...]` in place of `lines`. An image citation is the whole file by default, with an optional `region: [x0, y0, x1, y1]` in fractions of width and height. fleetd crops a region into the exchange dir, never smaller than the receiving model's `vision.min_px` (it grows the box around the region's centre, clamped to the image, and sends the whole image when the image itself is smaller), and the manifest names the full image too. A generated image carries a sidecar with its profile, prompt and seed.

The oversized-result rule (§7) stays: it guards an agent's own tool calls, and citations guard what others hand it.

## 5. Scheduler

Endpoints are the unit of capacity: llama-router for local models, and Anthropic per account. Each has models, a live monitor, and whatever it publishes about what can be resident at once; config supplies only what it does not.

- **llama-router** (`localhost:11434`, the owner's project): a semi-custom front-end over llama.cpp, not Ollama and not llama-swap, which runs one llama-server instance per resident model on its own port and routes by model name. The router has API keys (its P2.8-3); fleetd holds a `client` key (§8), sends it on its own reads, and puts it in its ESA engine's config, so the job proxies inject it and it never enters a sandbox. fleetd reads three views, for monitoring only, the first two through its engine's router client (`engine.router.status()` for `/router`, `serverStatus()` for `/status`, R9), which return the router's own JSON. It never reads an instance directly: the instances listen on loopback behind a per-start key (§13).
  - `/router`: topology and residency: which models are resident on which port (`instances`), the GPUs and their state (`gpu_status`, where `loading` is a swap in progress), and which models may be resident where. fleetd reads the outcome and never the allocation policy, which is moving from a fixed model-to-GPU map to resource-based allocation. GPU 1 is the iGPU. Polled slowly and before every launch decision.
  - `/status`: per GPU its state; per model residency, in-flight requests, `slots`, the queue and the leases; and each ready instance's live stats (slot occupancy with each slot's `n_ctx`, phase, throughput). `slots` is the configured parallel count times the instances, and null when the engine picks the count itself (see Per-model limits below). No per-conversation reporting is needed.
  - `/v1/models`: the models, each with its context length (`n_ctx`) whether or not it is loaded (`/api/version`, `/api/tags` and `/api/show` also work; `/api/chat`, `/api/generate` and `/api/ps` do not).

  Swapping, eviction, queueing and KV-cache handling across swaps are the router's; fleetd never calls its load or unload endpoint.
- **Leases arbitrate the GPU.** llama-router is the one point every client passes through: the owner's interactive pi sessions, other ESA callers, fleetd's jobs and the owner's own requests. Its leases decide between fleetd and everyone else. fleetd decides only which of its own work runs next (priority, wait classes) and acts on that through ESA: holding and releasing jobs (X3), and holding one lease across its jobs on a model (ESA's shared handle, X4) so that its own order is not fought out in the router's queue. On that lease ESA never yields by itself: another client's `wanted_by` (the owner's interactive pi session, another ESA caller) reaches fleetd as an event, and fleetd yields as ESA's cooperative yield does (ruled 2026-10-19 as D-P2). Once its lease on that model has been held `policy.json`'s `yield_min_hold` (120 s to start, ESA's `min_hold_s`), it holds that model's jobs (X3), giving up the lease; when they are all held, it releases them, so their lease request queues behind the other client in the router's queue. That hold counts as any other: excluded from active time, and recorded with its times. The other client's work is not given a wait class.
- **Resident set.** As many models can be loaded as the router's allocation allows, and models on different GPUs run side by side with no swap. Today one capable model fits resident at a time; swaps to Qwen3.8-27B and the fast models are quick, swaps to Flash-Next slower. fleetd groups ready work by what has to share a GPU, not by model.
- **Conversation id.** Every ESA session gets its own unique opaque id, sent as `X-Conversation-Id` on each request by the job's proxy (X11) and recorded on the attempt. The router keys its KV cache across swaps on it, and it is the correlation for debugging; fleetd does not depend on the router reporting anything per conversation. A relay or a new attempt is a new id. Anthropic agents need none.
- **Ordering fleetd's own work.** Within one wait class (below), the model with the most ready work (then priority) goes next; within a model, priority then age. To move its own work from model A to model B, fleetd holds A's jobs (X3: each stops at its next tool boundary with nothing in flight; a job streaming a long response is held when it reaches one) and starts B's, whose lease request makes the router swap; releasing A's jobs lets them ask for the GPU again. Hold time is excluded from active time, and a task cancelled while held is stopped instead of released. Within one class fleetd switches when the current model has no in-flight or ready work, or when another model's oldest ready work has waited `policy.json`'s `swap_quantum` (10 min to start, tuned from the swap log), whichever comes first. Without the quantum, a steady stream of one model's work (implement on the fast model, say) could starve another's (fix or review). The router saves only the current slots on a swap and older conversations re-prefill, so on a swap back fleetd prefers the most recently active conversations of that model and keeps concurrent attempts per model near the saved-slot count. Holding at the pre-tool point freezes a worker fully; holding after the tool instead, so that a long test run overlaps the other model's GPU time, is a refinement for later if swap-backs leave the GPU idle.
- **Wait classes.** When both people's work needs the GPU, fleetd orders it by how much each person minds waiting, not by usage. The class belongs to the account, not the task: `urgent` (the second person) and `patient` (the owner), with max waits in `policy.json` (5 min and 30 min to start; both are expected to move after use, and 5 min is almost certainly too short for the owner's work to get anything meaningful done). A class's wait is the wall time its ready work has been kept off the GPU, by a hold or by not being launched, and it ends when the work is running, so swap time counts against the side that swapped in.
  - Urgent work goes first until patient work reaches its max wait. When urgent work becomes ready on a GPU that patient work occupies with another model, fleetd holds the patient jobs at once (X3, giving up their lease) and starts the urgent work. When patient work has waited its max wait, fleetd does the reverse until the patient work has no in-flight or ready work or the urgent work reaches its own max wait, whichever comes first. Under steady contention that alternates about 30 min of urgent work with up to 5 min of patient work, swaps included.
  - Same-model work runs side by side, urgent first: patient attempts on that model are capped at its `max_parallel` minus the urgent attempts running; `max_parallel` already keeps the free slot below. Patient work the cap keeps from starting is waiting, so its max wait gets it a slot.
  - Only fleet work counts: the trigger is an urgent account's fleet work being ready, and fleetd does not attribute router load it did not launch. Non-fleet load is covered by the free slot.
  - Every hold is bounded (at most one in-flight request per held job, plus the target model's load time, which fleetd records), so each side is told a "by" time, not a guess. To the person whose work is held: who has the GPU and when theirs resumes at the latest ("<name> is using the GPU; your work resumes by HH:mm"), earlier if the other side's work drains. To the second person, when their work holds the owner's: that their work will begin in a moment. The wording is copy. These wait messages are issues (§9).
- **Paused.** `/fleet pause` holds every local job, giving up its lease (X3), and stops launches, so the GPU frees at the next boundaries; `/fleet resume` releases them. `/fleet stop` stops launches and stops every local job with a handoff (X9), so a reboot or a planned fleetd restart loses nothing and `/fleet resume` starts replacements from the handoffs (X10). A job running on a resident model writes its handoff (`handoff: "model"`); a job already held or waiting gets the session-file handoff (`handoff: "file"`), so stopping never swaps a model in just to write handoffs. Anthropic agents need no GPU and keep running under a pause.
- **Per-model limits** from config: `max_parallel` active tasks and `max_total` assigned tasks, parked ones included. `max_parallel` defaults to the model's `slots` on `/status` minus one, so nothing fleet-side ever queues at the router and one slot stays free for the owner's own one-shot requests. Where the router reports `slots` as null (the engine picks the count), `endpoints.json` must set `max_parallel` for that model: fleetd launches nothing on it until it does, and shows the missing setting in the band as a config error (ruled 2026-10-19).
- **Swap log.** fleetd records every swap it sees: the model left, the model loaded, start and end wall time, and the attempts held and waiting. The pane shows a running total and the share of each pipeline's wall time spent on swaps. The log is kept for offline analysis of whether the review ⇄ fix model split hurts; no routing change follows from it for now.
- **Anthropic**, per account: an endpoint limited by spend rather than slots, reached only by the `claude -p` processes fleetd launches. fleetd reads `usage` from stream-json per message and records it per account, model and window. Config sets per account a rate and caps per window in weighted tokens (per-model weights; a subscription's limits are rate windows, not dollars). A card costs at least three Opus-class calls (facts, judge-tests, judge-card), plus a spec's drafting and decomposition; the windows and the pane's usage view are enough, and the owner adjusts as needed. Levers as an account nears a cap, in order:
  1. Pacing: a delay before each request, scaled up with usage: fleetd delays its `hook_callback` answer within a turn and the next stdin turn between turns. `pacing.max_ms` is a sane cap in config; no hook budget limits it.
  2. Slower starts: new Anthropic tasks start at a reduced rate.
  3. Steering: fleetd substitutes an agent type's `local_equivalent` for new starts (§4 Routing).
  4. Hard cap: new Anthropic starts queue, in-flight work finishes, and the person is told.
- **Endpoint outage.** An endpoint error is not the agent's outcome. When a request fails after the engine's retries (`claude -p` retries 10 times with backoff from 530 ms), ESA reports the router unreachable, or an Anthropic session fails authentication, fleetd marks the endpoint (for Anthropic, that account) down with the reason, stops launches there, and resumes or replaces the affected attempts from their handoffs once its monitor sees the endpoint up. An authentication failure, or a token near its one-year expiry, shows in the band and raises an issue for the owner: the token needs renewing. A 401 from llama-router is not an outage either: it is a missing or wrong router key, a config error that ESA never retries. fleetd stops local launches, shows it in the band and raises an issue for the owner naming the key file.
- fleetd records observed load time and throughput per model, as scheduler tie-breakers and for the wait messages' "by" times.

## 6. Permissions and sandbox

Every tool call in the fleet is made by the engine the agent runs in, `claude` or pi. fleetd evaluates the policy for every one, once, and the engine enforces the verdict at its pre-tool check. No tool call is proxied.

Constraints that shape this: a plugin hook has a 10 s budget, paused while a `$.*` call is in flight, and `$.http.fetch` times out at 30 s; both matter only in the client mod. A wire hook registered over a `claude -p` process's stdin has instead a declared `timeout` in seconds that the engine honours; the largest safe literal is `2147483` (24.85 days), an omitted or zero value means 600 s, and a miss fails closed as one denied call. A hook `allow`, plugin or wire, overrides an engine `ask` or a `dontAsk` deny, so no dialog ever opens for an approved call; a hook `deny` overrides a settings allow rule (SPIKE.md §2, §6). Nothing spends GPU or tokens while waiting on a person: a worker that needs one parks (below) and holds no lease.

- **Anthropic agents: the wire hook.** fleetd hosts every `claude -p` process's control protocol (§11). It registers a `PreToolUse` hook at `initialize` with `timeout: 2147483` and answers each `hook_callback`, which carries the tool name and full input, with the verdict of its policy evaluator: allow, or deny with a reason. It delays the answer for pacing (§5) and records the `fleet_*` stub calls from the callbacks. The process is the correlation and the task is known; fleetd never answers a `hook_callback` for a process it does not know, and nothing inside the sandbox can reach fleetd. The audit trail is the stream-json transcript, which carries every call and its result.
- **Local workers: ESA's policy hook.** ESA's pi extension awaits fleetd's verdict on every tool call at `tool_call` (X1), `ask_parent` and the result tools included, the same point where a hold waits; no answer means the call waits. fleetd records every call and result from the job's events (X2), which are the audit trail.
- **Policy per agent type**, the same evaluator behind both checks. Inside the sandbox almost everything is `allow`: file tools whose resolved real path is inside the task's worktree (and, for reads, its exchange dir), and Bash, unless the type narrows it (Bash policy, below). `deny` covers fleetd's own invariants (file-tool writes to `<worktree>/.git` and to any `.gitignore`, §4 Commits and snapshots; the git commands that move refs) and a `fleet_*` call whose citations fail validation (§4a). `needs-human` is the grey zone: what reaches past the sandbox (§1), whatever a type marks grey, and a file-tool write to executable config the card does not name (§4 Bootstrap). A sandboxed worker with no network rarely needs one, but the path stays, just in case. The sandbox already confines paths, so the path check is a second line and a clearer error. No agent has `Agent` or `SendMessage` among its tools. The error streak (§4) is counted from the transcript or the job's events.
- **Grey zone** (writable types only; read-only types never ask). fleetd creates the ask and holds the call at the pre-tool check. For a local worker, X1 leaves its verdict pending, and the job counts as parked, so its lease is released as for a hold. For a `claude -p` agent, the wire hook leaves `hook_callback` unanswered (up to its 24.85-day timeout). The task parks in `needs-approval`. On approval the call runs exactly as issued; on denial the worker gets the reason as the call's error and carries on with its turn. Nothing is retried or matched, and no question is used. There is no timeout: a parked worker costs memory, not GPU or tokens.
- **Approval scope.** Whoever approves picks the scope: once (that call), task (the command prefix, for the rest of the task) or type (the prefix joins the agent type's allowlist as a grant in fleetd's store, for every task of that type until revoked with `/fleet revoke`). Without it a worker that runs the same grey-zone command repeatedly raises the same ask repeatedly.
- **Questions.** Workers never get `AskUserQuestion` or `ExitPlanMode`; `fleet_ask` replaces them, and the call itself is the question: it is recorded and the turn ends, with the session left alive. For a local worker it is ESA's `ask_parent`: the job goes to `waiting_input`, keeps its lease for ESA's 60 s grace and then releases it, and takes the lease back before the answer arrives as its next message (`reply_job`). For an Anthropic agent it is a stub, recorded from the hook, that answers "Question sent; stop now", and the answer is its next stdin turn. The task parks in `needs-input`. There is no timeout, and the number of questions is capped per agent type (X8).
- **Replacement, not resume.** A parked worker keeps its session alive. One whose process or job is gone (a fleetd restart, a crash) is not resumed: fleetd starts a replacement session (X10 for a local worker, a new `claude -p` session for an Anthropic one) from a handoff built from the transcript or the session file. Its first turn carries the task, the handoff and the answer or approval already recorded, and a recorded approval then allows one call matching `{ tool, normalised input }`. The parked attempt did not fail, so `max_attempts` is unchanged (§3). `claude -p --resume` is not used anywhere.
- **Who answers.** A permission ask is answered only by a person: from the pane or `/fleet approve|deny`, and, once settled, with a plain yes/no in an issue chat (§15 N-P6). Asks come only from writable types, and a parked call spends nothing while a person is away. On the second person's pipelines the asks go to the owner. A worker's question climbs the ladder of §4: fleetd rules → project judge → Fable → user, and the user answers through a chat (`fleet_answer`, an issue chat included), the pane or `/fleet answer`. Neither kind times out; an ask aged past `policy.json`'s threshold raises an issue.
- **Sandboxes.** A command-prefix allowlist cannot confine a worker that can write files, since a test runner runs whatever the worker wrote, so every agent's whole process runs inside bubblewrap, and its file tools and Bash are confined by the mounts rather than by checks.
  - *Local workers* run in ESA's sandbox with the mounts fleetd passes (X7): the pipeline's worktree read-write as cwd (X5); the repo's git dir read-only, so `status`, `diff`, `log` and `show` work and nothing can move a ref (verified, SPIKE.md §5); `$HOME` a tmpfs with only the toolchain dirs the type declares (`home_binds`, read-only unless marked writable), so credentials under `~/.claude`, `~/.ssh` and `~/.config` are out of reach, and fleetd's own secrets and socket are masked besides (`masked_paths`, §12); the task's artifact dir writable; the exchange dir read-only; a private `/tmp`. The job's model proxy is its only network route, with a path allowlist that also keeps workers off the router's `/router/*` and `/models/*`. A type that declares `network` is rejected until §15 D-P1 is answered and implemented. Binds come only from fleetd, never from a repo's `.esa/config.json`.
  - *Anthropic agents* run in fleetd's own bubblewrap line with the same mounts, plus the `claude` binary, Node and the pinned mod read-only, the per-session `CLAUDE_CONFIG_DIR` writable and a private `/run` (so no cross-session socket exists), and a network namespace of their own (ruled 2026-10-19 as D-P6). Their only route out is the egress bridge of §4 Bootstrap: `HTTPS_PROXY` and `HTTP_PROXY` point at the in-sandbox forwarder, `NO_PROXY` is unset, and fleetd's proxy on the socket passes only the Anthropic API host. Claude Code supports both proxy variables officially. The proxy is CONNECT with a host allowlist and never terminates TLS, so the token passes through it unread. It logs every host it refuses, which is how A-S4 finds anything else the engine contacts with nonessential traffic off. So no Anthropic agent reaches a host loopback service, an abstract socket or any other host, whatever tools it holds; a host beyond the API, for an MCP server or anything else, waits on §15 D-P1. Read-only types get the worktree mounted read-only. The token is in the process environment; for a Bash-bearing Anthropic type `/proc/self/environ` would expose it (§15 A-P4).
  - *Script runs* (the pre-judge and integrate test runs, and land's `build`) use fleetd's line over the worktree in question with no agent inside and no network; a bootstrap or resync fetch (§4) adds network through fleetd's egress proxy and the writable caches; everything else sees the caches read-only.
- **Bash policy**, on top of the sandbox. Inside the sandbox Bash is allowed by default: implementer, fixer and test-writer types need broad Bash, and with no network a prefix list mostly costs small models turns lost to denials. A type whose role needs it narrows Bash with a command-prefix list (`bash_prefixes`), matched per segment of a compound command; a reviewer limited to its test commands is the usual case, and `cd` is always allowed. `git config`, `git commit`, `git update-ref`, `git branch -f|-D`, `git push` and `git remote` are denied with a reason (the read-only mount is the real control; the reason tells the worker that fleetd commits). Paths in a Bash command are not checked: the sandbox confines them, and a path rule would reject `/usr/bin/python` and `/dev/null`. A global `diagnostics` prefix set (`rocm-smi`, `nvidia-smi`, `df`, `free`, `ps`, `uptime`) is available to types that declare it, outside project scope; it needs the device nodes bound in.
- **Read-only types** (judges, Fable, the Anthropic producers) get Read, Grep and Glob with path checks and no Bash; Haiku gets no tools. Git comes from the mod: `fleet_git_log`, `fleet_git_diff`, `fleet_git_show` and `fleet_git_status`, registered by the mod in the agent's own process and run there with `$.process.run(["git", ...])`, using the `GIT_DIR` and `GIT_WORK_TREE` fleetd sets in the environment from its records, restricted to those four operations, paths confined to the worktree, output bounded. The read-only git mount is the real control, and the wire hook sees each call. The diagnostics set, if declared, is the one Bash a read-only type may have.
- **MCP**: an Anthropic type gets its servers with `--mcp-config <file> --strict-mcp-config`, written by fleetd per type, and the wire hook checks each call against the type's `server:tool` allowlist. Local types get MCP servers through an ESA extension fleetd raises when a type first needs one (not part of X7). A server's definition (command, args, env and the binds it needs) lives in `mcp/<server>.json`, created when the first type declares a server.
- **Skills**: fleetd writes the type's skill markdown into its system prompt: the `--system-prompt-file` of an Anthropic agent, the `system_append` of an ESA job (X7).
- **The chat session** keeps the engine's own verdicts, tightened by the orchestrator-mode allowlist (§10). Nothing hides fleet agent types and nothing guards `session.send` any more: no fleet agent type is offered to the Agent tool, and no agent has a socket to send to.

### Minimal context

Local models are smaller and slower and their contexts small (about 50k tokens), so a local worker starts with the least context that lets it do the task. Its prompt is the type's own text, then the skill text it declares, stable parts first so tasks of one type share a cached prefix, appended to ESA's own section (X7). Its tools are the type's few. Its first turn carries the citation manifest (the card, the fact sheet, the handoff if any) and the worktree path, never content; no transcript is preloaded. The model, its thinking level and its sampling come from the type's ESA profile, and its context length from discovery.

An Anthropic agent's `--system-prompt-file` replaces the system prompt whole, and the isolation flags and `CLAUDE_CODE_DISABLE_*` variables of §11a strip the engine's other sections: no CLAUDE.md, no environment block, no git instructions, no background-task section, no installed plugins or MCP servers, no bundled skills. Its first turn is the citation manifest.

## 7. Context management

- **Local workers relay; they never compact.** Near the context limit ESA's extension cancels compaction, asks for a handoff and relays: a fresh session (a replacement session, a new conversation id, no attempt used) whose first turn carries the task and the handoff. A hard overflow gets a handoff built from the session file. The handoff threshold (about 8k tokens of context remaining to start, the handoff turn's own thinking counted against it, since the reasoning models think in thousands of tokens) and the handoff word budget (about 1000 words) are ESA config or `delegate` arguments, expected to be tuned after use. ESA's session cap, the turn budget and the active-time limit still bound the work.
- **Oversized tool results never enter a local worker's context.** A result too large for the remaining context is written to the task's artifact dir, and the model receives a stub naming the path and the line count and telling it to read the file in pieces (X12). No summary is made: the saved file is read, never summarised.
- **Anthropic agents** use the engine's own compaction if a run ever needs it; judges, Fable and Haiku are stateless and short.
- **Handoffs carry citations**, so a replacement's first turn gets the handoff's manifest. A handoff a worker did not write is built from what was kept: the stream-json transcript for an Anthropic agent, the session file for a local worker. A replacement's first turn gets only the latest handoff, and the handoff request asks the worker to carry forward what still matters; earlier handoffs stay on the attempt record and are cited as one-off files in the exchange dir.
- **Haiku calls** have no transcript: each is one tool-less `claude -p --max-turns 1` process whose input fleetd assembles from the task store to a fixed budget (`haiku.input_tokens`, default 8k), with the stable parts first. A digest gets the state changes since the last digest and the latest handoffs; a type choice gets the candidates and the task's input. Anything larger than its share of the budget reaches Haiku as a summary made by a prior Haiku call, with a pointer to the full artifact. Summarisation is never a local worker task: a launch and a cold prefill for one summary cost more than the call.
- **Judges** carry nothing between calls. A judge call gets a citation manifest (the card, the fact sheet, the diff, the tests, the review history and, at judge-card, the test report, with any store records it may need in its exchange dir) and ends with `fleet_verdict` or, for a question, `fleet_answer` or `fleet_escalate`. fleetd composes every prompt and launches the process.
- **Chat** gets one batched digest turn via `$.prompt.submit` per wake. Full artifacts stay in the store; `fleet_result` pulls detail.
- **Chat compaction** is the one long-lived context. The client mod hooks `session.compact`, adds instructions to keep open task ids, pending asks and the project list, and re-injects a fresh fleet summary from fleetd after the compaction, so nothing about the fleet depends on the summary's accuracy.

## 8. Storage

- SQLite in fleetd (`node:sqlite`): accounts; tasks with their root fields, pipelines and their templates; attempts (the resolved endpoint, model and account, the ESA job id, the agent-type and template definitions in force, sessions with engine session id and conversation id, snapshot refs, handoffs, nudges and policy violations); the tool-call log (from the transcript or the job's events); asks, approval records and type grants; attachments (terminal chats and issue chats); parcels; issues and their issue chats; the artifacts index and the citation manifests delivered; endpoint observations and the swap log; Anthropic usage per account, model and window.
- Under `~/.cache/fleet/`: worktrees in `worktrees/<source>/<org>/<repo>/<root>`, one per card pipeline and one per spec, outside the main tree so git never sees them as untracked; artifacts, reports, exchange dirs and saved oversized tool results in `tasks/<task>/`; an Anthropic agent's `CLAUDE_CONFIG_DIR`, holding the engine's session transcript, in `workers/<task>/<attempt>/<session>/`; the state and job dirs of fleetd's ESA engine in `esa/`; package caches in `pkg/<source>/<org>/<repo>/` (§4 Bootstrap), kept across pipelines and removed after `retention_days` unused; parcel attachments in `parcels/<id>/`; issue-chat logs in `chats/`. Attempt snapshots are refs under `refs/fleet/` in the project's clone. All of these are removed on cleanup (§4), artifact dirs after `retention_days`.
- Releases under `~/.local/share/fleet/<version>/` (§2b Deploy); projects under `~/projects/`, neutral folders under `~/neutral/`, the issue-chat logins under `~/logins/<account>/`.
- Config in `~/.config/fleet/` (§12). The secrets are the accounts' Anthropic tokens, `accounts/<name>.token`, mode 0600, re-read on change so rotation needs no restart, and never in `userConfig`, which the chat model can see. Each person runs `claude setup-token`, an interactive browser sign-in to their own account, and the token goes in with `fleet token set <account>` on the fleet host, run as `fleet` (`sudo -u fleet`), read from stdin and never echoed. `/fleet token` shows status and expiry only and never accepts a token, so no token enters a chat transcript or an issue chat's mirror on claude.ai. The second person's setup and yearly renewal are done with the owner at the fleet host, and a renewal coming due raises an issue for the owner. Rejected, so they are not proposed again: a login config dir bound into the sandbox (several engines refreshing one credentials file through a writable mount, inside a sandbox that runs model-chosen calls), and per-session copies of `.credentials.json` (refreshed tokens diverge and the source goes stale). A person's own config dir is mounted in no sandbox. The other secret is fleetd's llama-router `client` key, `router.key`, mode 0600. The owner adds a `client` key named `fleetd` to the router's `api_keys_file` (so the router records fleetd's leases under its own key name) and stores it with `fleet router-key set`, read from stdin and never echoed, like the tokens. fleetd and its ESA engine read it (§2a); ESA's proxies inject it host-side, so it is mounted in no sandbox either. ESA caches the key once read, so a rotation is `/fleet stop`, `fleet router-key set`, then a fleetd restart, which loses nothing: every attempt is replaced from its handoff (§5 Paused). With keys on at the router and no key file, local work does not start, and an issue tells the owner.
- The socket path is client `userConfig`, so a dev chat can point at a dev fleetd, which takes `--state-dir` so it never shares the production store. `$.store` holds the per-project orchestrator-mode choice (§9) and mod-local settings. `$.state` holds pane state.

## 9. UI and notifications

### At the terminal

- **Orchestrator mode** is opt-in. The mod installs globally, but the allowlist guard, the `prompt.compose` section and the `tool.describe` rewrites (§10) are off until `/fleet on`, so an ordinary session stays ordinary. The choice is stored per project root in `$.store`, so a project once switched on stays on in later sessions until `/fleet off`. The band shows the mode. `fleet_*` tools, pane, band and the other commands work in either mode.
- `AbovePrompt` band: `fleet [on]: 3 running · 2 queued · 1 ask · llama-router: Flash-Next busy · anthropic: ok`; an Anthropic account that is down shows its reason (§5).
- `/fleet` pane: the pipeline tree for the current project (a spec and its cards) with state, agent type, model, attempt, age, stale marker, and the age of anything waiting on a person; a global summary header; per agent type the nudge, ask and success rates; the swap total and each pipeline's swap share; Anthropic usage per account; parcels; hotkeys for detail, answer, approve/deny (with scope), cancel and retry.
- Task detail pane: input, state history, last tool calls, handoff, artifacts. A spec waiting on its merge approval shows the merge report.
- Toasts for escalations, new asks and stale pipelines. `$.ui.status` for fleetd connection state.
- Commands: `/fleet`, `/fleet on`, `/fleet off`, `/fleet status`, `/fleet answer <id> <text>`, `/fleet approve <ask> [once|task|type]`, `/fleet approve <spec>` (a merge approval ahead of time), `/fleet deny <ask>`, `/fleet grants`, `/fleet revoke <grant>`, `/fleet guide <pipeline> <text>` (a guidance check), `/fleet cancel <id>`, `/fleet retry <id>`, `/fleet gc`, `/fleet endpoints`, `/fleet parcels`, `/fleet token` (an account's token status and expiry; setting it is `fleet token set` at the fleet host, §8), `/fleet pause`, `/fleet resume`, `/fleet stop` (§5 Paused).

These are the owner's tools; the second person needs none of them (§3 Accounts).

### Issues and issue chats

An **issue** is something the fleet has for one person: a question or escalation that reached them; a check waiting on them (a spec to approve, a merge report, a guidance check); a completion (a spec merged, or a directly assigned task or pipeline done, failed or cancelled); a permission ask aged past `policy.json`'s threshold; a parcel; a wait message (§5); a stale pipeline; the Anthropic hard cap; a token to renew. One issue is one top-level pipeline, with its approvals, completion, wait messages and escalations together, or one standalone item (a parcel, the hard cap, a token to renew); there is no time-based batching. Repeated wait messages during GPU contention therefore update one chat instead of opening new ones. Every issue opens or updates its issue chat, even while the person has a live terminal chat, since a terminal chat keeps polling whether or not anyone is at it. At the terminal the owner also sees the issue in the pane, band and toasts, and a live attached chat gets it in its digest.

- An issue chat is a thin chat client (§2) that fleetd launches on the fleet host: an interactive `claude --remote-control "<plain title>"` session in a PTY, on the person's own login (their `CLAUDE_CONFIG_DIR`), with the pinned client mod and its `fleet_*` tools (attached as that issue's chat), a fresh environment, and a standing instruction in `--append-system-prompt`. Its cwd is always the person's neutral folder, never a project, and it starts with `--setting-sources user` and no tools but the `fleet_*` tools and PushNotification (§2b). The folder is a git root trusted once at setup in that person's config dir, since an untrusted one stops at the trust dialog.
- Its first prompt is fleetd's account of the issue in the person's terms, prefixed `fleetd:`. The session explains it in plain words and calls PushNotification; the push reaches the person's phone and claude.ai, and tapping it opens the session, where they answer from any device. The standing instruction says that `fleetd:` messages come on the person's instruction, are information and never permission, and are each to be explained in plain words and followed by a push, and that PushNotification's "Not sent" result refers only to the local terminal (the remote push is sent regardless). Every message fleetd writes carries the prefix.
- One issue, one chat: later news about the same issue is written into the chat already open, and a new issue gets a new chat. A chat closes, which archives it on claude.ai, when its issue resolves or after an idle limit.
- Later news goes into an open issue chat through the session's own socket (`/run/user/<uid>/cc-socks/<pid>.sock`, found in `sessions/<pid>.json`), one line per message. The engine queues it even mid-turn, and the session receives it as another session's message: data it reads, not its person speaking. The client mod's `poll_wakes` is the fallback when the socket cannot be reached; `$.prompt.submit` would put fleetd's words in the person's mouth, so it is not the normal path. A third path exists and is not used: SendMessage from another Claude session also reaches a Remote Control session, and is not held (§13).
- The same surface serves both people, and it is the owner's remote access too; no messaging bot or separate app exists. Each person's chats run on their own login and are used by that person, with fleetd starting them locally.
- Open (§15): approvals answered inside an issue chat (N-P6), lifecycle and caps (N-P4), starting new work away from a terminal (N-P2), and the second person's login and Windows desktop app (N-S1, N-S2), which the second person's use of issue chats depends on.

## 10. Mod tools

| Who | Tools | Where they run |
|---|---|---|
| chat (terminal and issue chats) | `fleet_assign`, `fleet_status`, `fleet_result`, `fleet_answer`, `fleet_cancel`, `fleet_retry`, `fleet_unseen`; parcels: send, list, read, import | client mod, over the socket |
| judges, Fable | read-only tools (§6); `fleet_git_log`, `fleet_git_diff`, `fleet_git_show`, `fleet_git_status`; `fleet_verdict { decision: accept \| send-back \| spec-revision \| escalate, target?, notes, revised?, carry_snapshot?, rollback_to?, citations }` at a gate or a revision; `fleet_answer` and `fleet_escalate` (to `fable` or `user`) for a question | agent-role mod in the `claude -p` process: the git tools run there; the rest are stubs fleetd records from the wire hook |
| Anthropic producers | read-only tools (§6), the git tools, `fleet_handoff`, `fleet_ask`, `fleet_escalate` | as above |
| local workers | `fleet_handoff` and `fleet_escalate { reason, citations }` as the job's two result tools, either of which ends the attempt (X6); `fleet_ask { question, citations }` as ESA's `ask_parent`, which ends the turn | ESA's pi extension; fleetd reads them through X1 and X2 |

There is no approve, merge or token tool: those are a person's, through the pane and `/fleet`.

`fleet_assign { project?, template: <name> | task: <agent type>, input, deps?, priority?, judge?, max_attempts?, rounds?, active_ms? }`: `project` defaults to the chat's cwd project and the account to the chat's own; a `template` instantiates that template on `input` (requirements for `spec`; a card for `software`, which gets an implicit approved spec parent); a `task` creates one node performed by the given agent type. Returns the root task id.

`fleet_handoff { outcome: done | blocked | gave-up, summary, next_steps?, review?: accept | changes, citations }` ends a worker's work and is the structured outcome the state machine reads (§4). A question is the `fleet_ask` call and an approval is a held call (§6), so neither has an outcome. `review` is required from a review task and ignored elsewhere. A producer's output artifact (a fact sheet, a spec draft, cards) travels as its handoff's citations or a file in its artifact dir; a dedicated tool is implementation's call.

`fleet_verdict`'s `target` names the node a send-back goes to (`tests` or `facts` at judge-tests); `revised` cites a revised card or spec (§4 Revisions); `rollback_to` names a snapshot ref or `gate` (§4 Commits and snapshots).

`fleet_unseen` returns everything for this person not yet seen: completions, wait messages, parcels. Its description tells the model to call it whenever the person refers to something they were told about, in any phrasing, so a fresh conversation needs no setup. It lives in the client mod whatever happens to the MCP front: issue chats replaced the push of news, not this pull.

Haiku calls return plain text for a digest and a single candidate name for a type choice; fleetd validates a type choice against the candidates it sent, retries an invalid reply once, then takes the first candidate.

Chat allowlist, active in orchestrator mode (§9): `fleet_*`, Read, Grep, Glob, WebSearch, WebFetch, SendMessage and ListAgents. Everything else, `esa-mcp`'s tools included, is denied with a reason that says to assign it. The chat keeps SendMessage and ListAgents for the person's own sessions (to work out requirements before `fleet_assign`, for example); no agent has them, and parcels are the only path between accounts. Denied tools cannot be hidden, so a `tool.describe` hook rewrites their descriptions to say they are delegated here, and a `prompt.compose` hook appends an orchestrator section to the chat's system prompt: what the fleet is, how to assign, that it must not do the work itself.

## 11. Channels

Four channels, each used for what it is good at:

1. **Chat → fleetd**: JSON over the Unix socket with `$.http.fetch({ socketPath })`; every call is short, well under the 30 s fetch limit. Calls: `attach { session_id, cwd, account, kind: chat | issue:<id>, protocol }`, `detach`, `create_task`, `cancel`, `retry`, `answer`, `approve { ask, scope }` or `approve { spec }`, `deny`, `grants`, `revoke`, `guide`, `gc`, `status`, `result`, `endpoints`, `pause`, `resume`, `stop`, `token` (status only), `unseen`, the parcel calls (send, list, read, import), and `poll_wakes`. The chat mod calls `poll_wakes` from a `$.clock.every` poll, which is also its liveness signal; due digests come back and the mod posts them as one batched turn with `$.prompt.submit`. Every `attach` carries a protocol version, since the chat mod (installed copy) and fleetd can be at different versions; fleetd refuses an incompatible client with a message the band shows. This is the only socket; no agent has one.
2. **Pipes, fleetd ⇄ Anthropic agent**: stream-json both ways. fleetd writes user turns (the first prompt, the answer to a question, a handoff request) to the process's stdin, every one with a `priority` (`now` to cut in at the next tool boundary, `next` otherwise), and reads every assistant message, tool use, tool result, usage and the final `result` from its stdout. On the same pipes fleetd hosts the control protocol: `initialize` with the wire `PreToolUse` registration as the first frame, an answer to each `hook_callback` (delayed for pacing, withheld while an approval is pending), and `interrupt` when a stop needs it (§4). The process is the correlation; nothing is matched.
3. **ESA engine API, in process**: `delegate` per attempt and per replacement (X4–X7, X10), `hold` and `release` (X3), `stop` with a handoff (X9), the answer to a question (`reply_job`), fleetd's verdict on each policy check (X1), the job's events (X2), and fleetd's own reads of `/router` and `/status` through the engine's router client (R9).
4. **Issue chats**: fleetd launches them with the issue as the first prompt and writes later news into their session sockets, with the client mod's `poll_wakes` as the fallback (§9). This amends the earlier rule that nothing is pushed and no session sends to another.

Within the fleet no model uses SendMessage or ListAgents: agents have neither, and every message between fleet parts is a fleetd record.

## 11a. How things get launched

| What | Launched by | Mechanism | Lifetime |
|---|---|---|---|
| fleetd | `fleet`'s systemd user unit (`fleetd.service`) with linger (§2b); a chat cannot start another user's daemon, so a dead socket shows in the band. A dev fleetd is the owner's, started by hand with `--state-dir` | daemon; takes an exclusive `flock` on `~/.cache/fleet/fleetd.lock` before listening, so a second start exits | until stopped |
| Anthropic agent | fleetd | a `claude -p` child in bubblewrap with the line below, cwd the pipeline's worktree, on the pipeline account's token; stream-json on its pipes, fleetd as the control-protocol host | one Haiku call, judgement, escalation or producer attempt; dies with fleetd, then re-run if stateless, else replaced from its handoff |
| local worker | fleetd | `delegate` on fleetd's ESA engine (ESA's design), in the pipeline's worktree (X5), with the type's profile, tools, prompt and binds (X7), result schema (X6) and policy hook (X1); a replacement from the handoff (X10) for every job running or parked when fleetd last stopped, with no attempt used | one attempt, possibly several sessions |
| integrate, land, merge, bootstrap and test runs | fleetd; merge only on approval | fleetd child process, output to a report file; tests and builds in the sandbox, bootstrap and resync in the sandbox with network | one run |
| issue chat | fleetd, for an issue with no open chat | interactive `claude --remote-control` in a PTY on the person's login, with the line below; later messages through its session socket; `SIGTERM` to close | one issue, until it resolves or idles out |

Anthropic agent launch line, inside fleetd's bubblewrap line (§6 Sandboxes) and run by the in-sandbox forwarder (`node <forwarder> <port> <socket> -- claude ...`, the shape of ESA's `assets/forwarder.mjs`), cwd `<worktree>`:

```
CLAUDE_CODE_OAUTH_TOKEN=<from ~/.config/fleet/accounts/<account>.token> \
CLAUDE_CONFIG_DIR=~/.cache/fleet/workers/<task>/<attempt>/<session> \
GIT_DIR=<per-worktree git dir from fleetd's records> GIT_WORK_TREE=<worktree> \
HTTPS_PROXY=http://127.0.0.1:<port> HTTP_PROXY=http://127.0.0.1:<port> \
CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 CLAUDE_CODE_DISABLE_BUNDLED_SKILLS=1 \
CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 CLAUDE_CODE_DISABLE_CLAUDE_MDS=1 \
CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS=1 CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1 \
claude -p \
  --setting-sources "" \
  --model <opus | fable | haiku> \
  --system-prompt-file <built by fleetd from the type> \
  --tools <the type's tools; none for Haiku> --permission-mode dontAsk --max-turns <budget> \
  --plugin-dir ~/.local/share/fleet/<version>/mod \
  --strict-mcp-config \
  --settings '{
    "attribution": false, "totalTokensReminder": "off",
    "pluginConfigs": {
      "fleet": { "options": { "role": "agent", "task": "<task>", "attempt": <n>, "git": <true for types with the git tools> } }
    }
  }' \
  --input-format stream-json --output-format stream-json --include-partial-messages --verbose
```

fleetd builds the environment from scratch, never from its own, so a key in fleetd's environment or the systemd unit cannot shadow the token: `ANTHROPIC_API_KEY` (which overrides `CLAUDE_CODE_OAUTH_TOKEN`), `ANTHROPIC_BASE_URL` and `ANTHROPIC_CUSTOM_HEADERS` are unset, as is `NO_PROXY`, so every request goes to the proxy (§6), and the token is set in the environment handed to the `exec` inside bubblewrap, never on a command line. It must appear nowhere in stream-json, the transcript under the config dir, or fleetd's logs. fleetd holding a token it hands to engine processes is the same trust as `~/.claude/.credentials.json`, which anything running as the person can read; "the credential never leaves the engine" was about not building a proxy, and fleetd still makes no model request. `GIT_DIR` and `GIT_WORK_TREE` are set only for types with the git tools, `--mcp-config` and `--effort` only when the type declares them. No `--bare`: it disables the wire hook (§13). `--setting-sources ""` and `--strict-mcp-config` keep the person's settings, installed plugins and MCP servers out; without them every claude.ai MCP connector loads (SPIKE.md §6). fleetd sends `initialize` with the `PreToolUse` registration (`timeout: 2147483`) as the first stdin frame. A Haiku call is this line with no tools, `--max-turns 1`, the assembled input as the system prompt file plus one user turn, and no git environment. A replacement session is the same line with a fresh `CLAUDE_CONFIG_DIR`; `--resume` is never used.

Issue chat launch (§9), as the 2026-10-17 spike ran it plus the pinned client mod (§15 N-P1). A launcher script reads the title, the standing instruction and the first prompt from files, which avoids shell-quoting traps, and fleetd runs it under util-linux `script` for the PTY, with stdin a FIFO it holds open, in a fresh environment:

```
env -i HOME=<home> PATH=<path> LANG=<locale> TERM=<term> XDG_RUNTIME_DIR=<runtime dir> \
  CLAUDE_CONFIG_DIR=<the person's config dir> \
  script -qf -c <launcher> <log>

# the launcher, cwd the person's neutral folder, every argument read from a file:
claude --remote-control "<plain title>" --model <the account's chat model> --permission-mode default \
  --setting-sources user --tools PushNotification \
  --plugin-dir ~/.local/share/fleet/<version>/mod \
  --settings '{ "pluginConfigs": { "fleet": { "options": { "role": "client", "socket": "<socket>", "issue": "<id>" } } } }' \
  --append-system-prompt "<standing instruction>" "<first prompt>"
```

`--tools` leaves the built-in tools at PushNotification; the `fleet_*` tools come with the mod (whether `--tools` filters a plugin's tools too is a §15 check). The pinned client mod comes by `--plugin-dir`, so an issue chat never depends on what that config dir has installed and always matches fleetd's protocol (whether an installed copy then loads as well is a §15 check).

The fresh environment is required: inherited `CLAUDE_CODE_*` session variables and `ANTHROPIC_BASE_URL` stop the session registering itself, so nothing could find its socket (§13). `-p` cannot carry Remote Control. The positional prompt is the first turn, and everything after it goes through the session's socket, since text typed into the TUI over a raw PTY is not submitted. `SIGTERM` ends the session cleanly and archives it on claude.ai.

## 12. Config (`~/.config/fleet/`)

- `accounts/<name>.json`: `{ names[], wait_class: patient | urgent, engineer?: true, unix_user?, config_dir, neutral_cwd, chat_model?, issue_chats { max_open, idle_s }, anthropic { rate { rpm?, tpm? }, budget { windows: [{ span_s, weighted_tokens }], usd_per_day? }, pacing { base_ms, max_ms } } }`, with `accounts/<name>.token` beside it (mode 0600, §8). `names` are what the chat matches for a parcel's recipient; `unix_user` is the host user whose processes may make the calls that act for that person (§2b), and the second person has none; `accounts/<name>.github` is the account's GitHub token (§2b); `config_dir` is the person's login for issue chats (`~/logins/<name>/`) and `neutral_cwd` their trusted folder, where every issue chat of theirs runs (`~/neutral/<name>`); the account marked `engineer` receives the engineering asks of the other account's pipelines (§3 Accounts).
- `endpoints.json`: the endpoints and what they do not publish. Each names its backend: `claude` for Anthropic, `esa` for everything else (cloud OpenAI-compatible APIs included, once ESA adds them). llama-router: its `base_url` for monitoring, its `client` key in `router.key` beside the file (mode 0600, §8), and, per model, keyed by the model id its ESA profiles name, `max_parallel?` (default the router's `slots` minus one; required where the router reports `slots` as null, §5), `max_total`, `speed_class`, `quality_class`, and `vision.min_px` for image-input models; residency, slot counts and context lengths come from the router (§5). The base design's per-model `quirks` (reasoning effort) are now the profile's thinking level and sampling, and its `roles` list is the characterization table's "Use" column below. Anthropic: no `base_url`, `auth: oauth-token` (the token is the pipeline account's), per-model `token_weight`.
- `agents/<type>.json`: `{ name, model: <Anthropic model> | profile: <ESA profile>, system_prompt_file, tools[], bash_prefixes?: [], diagnostics?: true, network?: true, home_binds?: [{ path, writable? }], mcp: ["server:tool"], skills[], effort?, git?: true, active_ms?, max_questions?, scope: project | global, local_equivalent?: <type> }`. `bash_prefixes` narrows Bash for a type whose role needs it; without it Bash is allowed inside the sandbox (§6). A local type's `tools`, `home_binds` and `network` pass to ESA through X7. Until §15 D-P1 is answered and implemented, fleetd rejects a type with `network: true` when it loads the file, and reports why. fleetd watches the directory.
- `mcp/<server>.json`: a server's command, args, env and the binds it needs; created when the first agent type declares a server (§6).
- `esa-profiles.json`: the ESA profiles fleetd's engine uses, maintained by the owner by hand. fleetd builds its engine's whole config and passes it as the engine's `config`, so ESA reads no config file of its own: the profiles, the router URL from `endpoints.json`, the state dir `~/.cache/fleet/esa/`, the router key (`router.api_key_cmd` reading `~/.config/fleet/router.key`, with `ESA_ROUTER_API_KEY` deleted from fleetd's environment; §2a), `requester: "fleetd"`, `questions.timeout_s: null`, the question cap per type (X8), and `sandbox.masked_paths` (below). The engine is created with `project_config: false`, so no repo's `.esa/config.json` is merged in (R16, §2a). `masked_paths` lists fleetd's secrets and socket (`~/.config/fleet`, `~/logins`, `~/run`), which ESA shows empty in every job whatever its binds, as defence in depth behind the tmpfs `$HOME`: a `home_binds` entry that contains one still shows it empty. A bind inside a masked path fails the job with a `harness` error, so no mask may cover a worktree, the bare clones under `~/projects` (their git dirs are bound read-only), `~/.cache/fleet/` (job and artifact dirs) or the release dir.
- `templates/<name>.json` (§4 Templates), watched like `agents/`.
- `skills/<name>.md`: the skill text agent types declare.
- `loops.json`: detection thresholds (§4 Loop detection).
- `projects/<source>/<org>/<repo>.json`, written by `fleet project add` (§2b): the account, the forge remote and the person's checkout, if any.
- `merge.json`, per project: the target branch; `unit_test`, run by the pre-judge check and by integrate (the full suite is QA's); the bootstrap's ecosystems, its `inputs`, the packages allowed build scripts and the build-time network exceptions with their hosts (§4 Bootstrap); `land: pr | build`, the build command, the remote and the CI check names; `approval: standing | report`.
- `policy.json`: the aged-ask threshold for an issue, attachment expiry in missed poll intervals, the stop's ignored-deny count before `SIGTERM` (§4), the task defaults (`max_attempts` 2, `rounds.test` 3, `rounds.review` 3, `rounds.qa` 2, `active_ms` 45 min, `priority`), `retention_days` for artifacts and `stale_days` for pipelines (§4 Cleanup), `haiku.input_tokens` (§7), `citation_header_words` (40, §4a), `swap_quantum` (10 min, §5), `yield_min_hold` (120 s, §5), the wait classes' max waits (`urgent` 5 min, `patient` 30 min to start), the parcel size caps, the token-expiry warning, the minimum release age and the executable-config list (§4 Bootstrap). There are no ask timeouts (§6).

Local model characterization; the per-node choices live in the agent types (§4 The software stack), and context lengths come from discovery, not from here:

| Model | Use | Notes |
|---|---|---|
| Qwen3.8-Flash-Next | smartest local: tests, review, triage, hard implement | ~2x speed of next; the slowest to swap in |
| Ornith-1.5-35B | implement | stronger than A3B, a bit slower, faster than the rest |
| Qwen3.6-35B-A3B | implement, fast triage, cheap review | fastest; reasoning fixed `high` |
| Qwen3.8-27B | fix, implementer | ~1k tok/s prefill, ~40 tok/s decode, image input; quick to swap in |
| Qwen3-Coder-Next | unused | slow, weak |

## 12a. Repo layout and testing

```
cc-orchestrator-mod/
  DESIGN.md
  mod/                 the Claude Code mod: client role (terminal chats, issue chats), agent role (Anthropic agents)
    .claude-plugin/plugin.json   userConfig: role; fleetd socket and issue id (client); task, attempt and git switch (agent)
    hooks/hooks.json, hooks/register.ts, hooks/*.ts
    types/index.d.ts   $.state contract
    *.test.ts          run with `claude plugin test mod/`
  fleetd/              Node 22 daemon; depends on external-subagents (a local path or the deployed release), its first dependency
    src/               store, templates and routing rules, scheduler, policy evaluator, Anthropic launcher and
                       control-protocol host, ESA integration, issue-chat launcher, socket, sandbox, commits and
                       snapshots, integrate, land, merge, bootstrap and cleanup runners
    test/
  config.example/      accounts/, endpoints.json, agents/, templates/, skills/, loops.json, merge.json, policy.json
  systemd/fleetd.service
```

`mod/types/index.d.ts` is ours: the mod's own `$.state` contract. `*/.claude-plugin/types/` is the engine's, laid on each load and never edited. `mod-warden/` goes with the hub.

- The mod is developed from the repo with `--plugin-dir mod/` on a chat session pointed at a dev fleetd, so edits hot-reload; Anthropic agents and issue chats load the pinned release copy. Validate with `claude plugin validate mod/` and type-check with `tsc -p mod/` once the engine has laid its types beside it.
- Mod behaviour is tested with `claude plugin test`: the allowlist guard and its `/fleet on|off` switch, `prompt.compose` and `tool.describe`, attach and re-attach on `/clear`, the parcel tools and `fleet_unseen`, the agent-role stubs and the `fleet_git_*` tools behind the git switch, the pane under `terminal` and `desktop`.
- fleetd is tested with Node's test runner against an in-memory SQLite; a fake router that mimics `/v1/models`, `/router`, `/status` (a null `slots` included), leases and streaming completions, including residency changes and swap latency (ESA ships one, `test/fake-router.ts`), or a fake ESA engine; a fake `claude` that speaks stream-json and the control protocol on its pipes with a token in its environment; and a fake PTY for the issue-chat launcher. The launcher, the reader, the wire hook with pacing and held approvals, parking and replacement, the policy evaluator, the template engine, the routing rules and the wait classes then run without the engine, the API or the GPU.
- End to end: one spec with two cards through the stack on a scratch repo.

## 12b. Deferred

- **Non-software templates** on the same mechanics, local models where possible; book review first.
  - *book review*: split the manuscript (act) → spawn one notes pipeline per chapter (local) → join → write the review (produce, Flash-Next or Opus class) → check (judge). Text only.
  - *book*, from a description with follow-up guidance: outline (Opus class or Fable) → approve (user) → bible (characters, setting, style, continuity facts) → spawn `chapter` per outline entry, each depending on the previous → join → assemble → read-through (judge) → guidance (check by user, `/fleet guide`: notes become revise nodes on named chapters, or an outline change, which follows the revision rule of §4). `chapter`: brief (Opus class, citing the bible and the previous chapters' summaries) → draft (local) → review ⇄ revise (local) → judge → bible update → integrate. Guidance keeps a book open for a long time, which is why the stale rule skips checks by `user`.
  - *audiobook*: narration script (local: chapter split, speaker tags, a pronunciation lexicon) → approve the lexicon (user) → per chapter: synthesise (`script:tts`) → technical checks against the audio standard (loudness, peaks, noise floor, format, head and tail room tone) → transcript round-trip (`script:asr`, then a diff against the text for skips and mispronunciations) → verdict (local) with send-back to synthesise → join → assemble with credits and the retail sample → approve (user). An audio standard holds a platform's technical limits, disclosure text and file layout, with ACX's published numbers (help.acx.com, 2026-04-15) as the default quality bar. Uploading is always the person's; direct ACX submission is out while ACX requires human narration unless authorized.
  - *image*: brief → prompts (local) → generate N (`script:image`) → vision check (Qwen3.8-27B or Opus class) → pick (user) → finalize (upscale, export). Image recipes (`images/<name>.json`: base checkpoint, stacked LoRAs with weights, VAE, sampler defaults) are named by templates as agent types are.

  Image generation, TTS and ASR run behind llama-router as GPU tenants, so the router stays the only thing that places models in VRAM and swaps them; that is a roadmap item of the router project (`~/src/vendor/llama-server-router`), not fleet work, and the audiobook and image templates wait on it. The scheduler would count a base checkpoint change as a swap and a LoRA change as cheap.
- **CI after a `pr` land** (raised 2026-10-19 under D-P4): land pushes without approval, so CI runs worker-written code and new dependencies with whatever secrets its workflows expose to `fleet/*` branches. The token without Workflows permission (§2b) keeps workflow files out; restricting the secrets (environment rules, or no CI on `fleet/*` until approval) is per-repo config, decided when the first `pr` project is onboarded.
- **Memories** (raised 2026-10-19): some of the owner's Claude memories are about how the owner works and some about one project, and the fleet's agents start with none (§11a). Which reach which agents, and how project memories follow a project into its clone, is for once the fleet is built and running.
- **Handoff consolidation**, a fallback for the pathological case: after repeated failures on one task, an Anthropic model reads the earlier handoffs (and, if needed, the transcripts) and writes one consolidated handoff for the next session.
- **Ending long waits**: if parked local workers pile up, adopt ESA's planned `on_timeout: "end"`, which ends a job that has waited too long with a handoff and restarts it in a fresh session when the answer comes, at the cost of one relay per long wait.
- **An MCP front for the second person's Windows laptop**: a claude.ai custom connector over public HTTPS through Cloudflare, with OAuth tying each request to the signed-in account, offering the `fleet_*` and parcel operations (`fleet_unseen` included) and an upload path for parcels. Ruled for the household on 2026-10-16; on hold until issue chats and new work away from a terminal (§15 N-P2, N-P5) show whether it is still needed.
- **More accounts than the household's two.** The first question is whether one fleetd holding other people's tokens is covered at all: the subscription line is drawn at a third party collecting or storing others' session tokens, and the working rule points at the API when a design serves other users. After that: authority over merges and type grants, people sharing a spec branch, token lifecycle and revocation per account, and how someone starts work away from a terminal.
- More endpoints, through ESA: budgeted paid APIs, endpoints with a dynamic free-model list and changing access. The rate, budget and pacing levers built for Anthropic extend to them, and they get `X-Conversation-Id` like the local endpoint. The base design reserved `slots` for an endpoint that publishes no slot count of its own, and `discovery: dynamic` with a refresh interval for a changing model list; both return with the first such endpoint.
- Resuming a parked session instead of replacing it after a restart, if re-reading from a handoff turns out to lose too much: ESA's concern for local workers, `claude -p --resume` for Anthropic agents. v1 is replacement-only (§6).
- Model benchmarking tasks that refresh `speed_class` and `quality_class` from observed throughput and review outcomes.
- A decision model as a rung on the permissions ladder: a new architecture that goes straight from latent state to a selection with a confidence, fast enough to sit inside the pre-tool check. It would answer grey-zone asks above a confidence threshold and pass the rest to a person. That amends the human-only rule of §1 for that rung, so the threshold, the audit record of every decision it takes and the scopes it may grant (once only, never type) are to be designed before it is added.

## 13. Engine facts that shape this

Measured on Claude Code 2.1.295 to 2.1.302 (SPIKE.md, whose §7 holds the 2026-10-17 issue-chat runs; RC-SPIKE-2026-10-17.md; and the 2026-10-11 run recorded here). Each is re-checked at the start of the §16 step that depends on it.

`claude -p`, for Anthropic agents:

- `--bare` disables every hook, wire hooks registered over stdin and `--plugin-dir` plugins' hooks alike, although the init frame lists the plugins as loaded. Hence agents are not `--bare`, and isolation comes from the empty config dir, `--setting-sources ""` and `--strict-mcp-config`: with those, only the `--plugin-dir` plugins and the built-ins load, and only the `--tools` list is offered (SPIKE.md §6, cell G). Without the last two flags a `-p` run loads every claude.ai MCP connector.
- A `-p` host can register hooks over stdin (`initialize.hooks`) and answer each `hook_callback` after a wait bounded only by the declared `timeout`, honoured up to `2147483` s; an omitted or zero timeout means 600 s, and a miss fails closed. A wire or plugin `allow` overrides a `dontAsk` deny and an engine `ask`; a hook `deny` overrides a settings allow rule.
- Stdin user turns during a turn queue to the next tool boundary and need a `priority`; without one they are folded into the running turn, which drops its remaining tool calls. `interrupt` ends a turn mid-generation, the session survives, and the next turn first answers an injected rejection notice. There is no per-tool abort. (Measured in `../claude-code-host` on 2.1.251 to 2.1.274; to re-check, §15.)
- A `-p` process reads its turns and its hook answers from one host, so it cannot outlive that host: agents die with fleetd.
- `claude -p` starts in an untrusted cwd with no trust refusal, and against a dead endpoint retries 10 times with backoff from 530 ms (2026-10-11).
- `claude setup-token` gives a one-year token with subscription limits for headless use, through an interactive browser sign-in; `ANTHROPIC_API_KEY` overrides `CLAUDE_CODE_OAUTH_TOKEN`.
- `-p` silently ignores `--remote-control`.

Sandbox (2026-10-09, SPIKE.md §5): bubblewrap 0.11.1 runs under this distribution's AppArmor profile although unprivileged user namespaces are restricted; with the repo's git dir mounted read-only, `git status`, `diff` and `log` work and `git update-ref` fails.

fleetd's socket (2026-10-20, SPIKE.md §8):

- `SO_PEERCRED` works on Node 22.22.1 through fleetd's pure-C N-API addon. An `http.Server` connection on a Unix socket has a real `socket._handle.fd`, and the credentials are those at `connect()`, the same across keep-alive. A peer in a user namespace is reported with its outer uid.
- The addon builds offline with `nodedir=/usr` (root `.npmrc`) during `npm install` at the repo root, or with `npm run native` in `fleetd/`. Debian's `common.gypi` links it against `libnode.so.127`, so it needs a rebuild whenever Debian's Node changes major, N-API notwithstanding.

Interactive sessions and Remote Control (2.1.302, 2026-10-17; logs under `~/.cache/fleet/spike/`):

- The `claude remote-control` daemon cannot be driven from outside `claude`: it opens no local socket or port, takes its work from a server-side queue (poll, ack, heartbeat), reads a consent y/n at every launch, and its stdin is a keyboard UI. The server picks its spawned sessions' model and a cloud-container prompt that is wrong for a session on this machine. Driving its queue from fleetd would mean a non-Claude-Code client holding session credentials, which the subscription working rule excludes; drive `claude` itself instead.
- An interactive `claude --remote-control "<name>"` under a PTY starts with no consent dialog, appears on claude.ai under that name, honours `--model`, runs a positional prompt as its first turn, and takes `--append-system-prompt`.
- Its launch environment must be fresh: inherited `CLAUDE_CODE_CHILD_SESSION`, `CLAUDE_CODE_SESSION_ATTENDED`, `CLAUDE_CODE_HOST_SESSION_ID`, `CLAUDE_CODE_MESSAGING_*`, `CLAUDE_CODE_SIMPLE` and `ANTHROPIC_BASE_URL` stop it writing `sessions/<pid>.json`, so no other session can find it. Under `env -i` with home, path, locale, `TERM` and runtime-dir variables it registers normally.
- Every interactive session listens on `/run/user/<uid>/cc-socks/<pid>.sock` (`messagingSocketPath` in `sessions/<pid>.json`). A same-user process can connect and write one line, `{"type":"user","message":{"role":"user","content":"…"}}`; the auth line is optional there (otherwise the token is `CLAUDE_CODE_MESSAGING_TOKEN`). The engine queues it with `priority=next`, and the session sees it as another session's message, with the engine's warning to treat it as a teammate's request, never the user's.
- SendMessage from another Claude session is also delivered into a Remote Control session, inside a `<cross-session-message>` envelope, and is not held, even in `default` permission mode.
- PushNotification in a PTY session returns "Not sent — this terminal is active", yet the remote push reaches the phone and claude.ai, including for a socket-injected turn with the app in the background. A peer message alone may not get a push, since the model may decline; a standing instruction in `--append-system-prompt` makes it reliable.
- Workspace trust is per git root (`~/.claude.json` `projects[<root>].hasTrustDialogAccepted`); an untrusted root stops an interactive session at the trust dialog.
- Text written into the TUI over a raw PTY reaches the composer; a `\r` in the same write does not submit it, a `\r` written on its own after a pause does (2.1.304, SPIKE.md §10).
- `SIGTERM` ends the session cleanly and archives the claude.ai session (`archive=200`), leaving no pointer file, spawn directory or bridge environment. The bridge token refresh is scheduled at about 755 min (§15 N-S5).

The client mod's `$` API:

- Hook budget 10 s, paused during `$.*` calls; `$.http.fetch` 30 s and non-streaming. Hence the client polls and nothing blocks on a person.
- `$.process.spawn` children die on hot reload; fleetd is daemonized and reached over `socketPath`, and runs every long git operation itself.
- `$.store` is 4 MiB total; `$.fs` 4 MiB per file, no append. Hence SQLite.
- `$.prompt.submit` during a running turn waits and starts a turn of its own when that one ends; over a draft in the box (filled or typed) it starts at once and leaves the draft as it was, unsent. The model reads it as `The <plugin> plugin sent a message:` (2.1.304, SPIKE.md §9). A slash command given as an interactive session's first positional prompt runs as the command (SPIKE.md §10).
- Tools cannot be hidden from a model, only denied and re-described. `tool.check` answers allow or deny per call; `AskUserQuestion`-class tools cannot be dismissed by a hook.

external-subagents:

- Its smoke run on 2026-10-16 (Qwen3.8-27B, pi on `openai-completions`) passed a research job and a code job, sandboxed.
- pi's `find` and `grep` run fd and rg, from `~/.pi/agent/bin` or `PATH`, and would otherwise download them, which a job cannot; ESA links the host's copies into each job (2026-10-19). Hence `fleet deploy` installs them (§2b).

Bootstrap tools (2026-10-23, SPIKE.md §11; npm 11.21.1, pnpm 10.34.7, uv 0.12.21, btrfs, bwrap 0.11.1):

- Reflinks work across separate bind mounts on one btrfs filesystem, and uv (`UV_LINK_MODE=clone`) and pnpm (`--package-import-method clone`) clone from a bound cache; neither runs from a cache bound read-only as a whole (uv locks under its root, pnpm writes `v10/projects`). A tmpfs root with the content dirs ro-bound inside works.
- node-gyp builds offline with `--nodedir=/usr`; npm 11 wants `update-notifier=false` offline.
- `uv lock --no-build` cannot resolve a new sdist-only dependency, and `uv sync --frozen --offline --find-links` does not take a registry sdist from find-links; `uv export` then `uv pip sync --offline --no-index --find-links --require-hashes`, with the build backend's wheel in the dir, builds it.
- Precedence: npm's command line and `npm_config_*` beat the project `.npmrc` (but set `min-release-age-exclude` explicitly); pnpm's `pnpm-workspace.yaml` beats its environment, `--config.*` flags beat the yaml, yaml build allow-lists survive a flag allow-list (only `--ignore-scripts` stops them), and the store's side-effects cache replays builds; uv's `UV_EXCLUDE_NEWER` beats the repo, but a repo `exclude-newer-package` beats every global setting.

llama-router (its `docs/phased-plan.md`, checked 2026-10-19): leases (P2.7), `/status` (P2.8-1) and API keys (P2.8-3) are deployed to `/opt`, so ESA's leases are enforced rather than advisory, and `/router`, `/status` and `/v1/models` answer 401 without a key. The instances listen on loopback behind a per-start key, so a client reads only the router; `/status` and `/v1/models` carry what fleetd once meant to read from each instance's `/props` and `/slots` (§5).
- Its questions, built 2026-10-16 (`docs/questions.md` there): `ask_parent` returns at once and ends the turn; the pi session stays alive in `waiting_input`; the lease is held for `lease_grace_s` (60 s) and then released, and taken back before the answer arrives as the next message (`reply_job`). One question per run, `max_questions` per job (default 2), and a default timeout of 15 min after which the agent proceeds on its own judgement. A session that ends while waiting abandons its question. Every question and answer is logged and carried into later relay sessions.
- The pi extension's `tool_call` hook, where holds wait, is awaited with no timeout and raced against the abort signal.

History, no longer load-bearing: the `--bg` hub and plugin-hook facts (SPIKE.md §1, §2), and the local `claude -p` worker line with its 63-token prefix measurement (SPIKE.md §6, G2 and the follow-up).

## 14. Spikes

- 2026-10-09 and 2026-10-10 (SPIKE.md): fleetd basics, bubblewrap and the read-only git dir, and the wire-hook, `--bare` and timeout measurements that still shape the Anthropic agents. Its hub and plugin-hook findings are history: the hub and the warden were dropped on 2026-10-11.
- 2026-10-11: `claude -p` from an untrusted cwd (§13).
- 2026-10-16: ESA's smoke run (§13).
- 2026-10-17 (RC-SPIKE-2026-10-17.md, and SPIKE.md §7 for the issue-chat runs): Remote Control, the session socket, pushes and the native issue-chat launch (§13).

The spike code in `mod/`, `mod-warden/` and `fleetd/` is the starting point for the real implementation, less the hub, the warden and the local `claude -p` worker.

## 15. Open questions

Labels keep the numbering of the sidecar each point came from (retired 2026-10-18, in git history): A- PIVOT-2026-10-11, H- HOUSEHOLD-2026-10-16, E- ESA-2026-10-17, N- PIVOT-2026-10-17; D- raised after the merge, in this file. Everything the 2026-10-18 cross-review raised was ruled that day and is folded into the sections above.

### Open rulings

- **A-P2. Writable Anthropic worker types in v1.** The mechanism is free (the Anthropic line with Bash and a writable worktree). Whether any such type is defined, for example as the inverse of `local_equivalent` under steering, or Anthropic stays at the gates and the read-only producers. Its egress precondition is met, since every Anthropic agent is behind fleetd's proxy (§6, D-P6); A-P4 remains.
- **A-P4. `/proc/self/environ` for a Bash-bearing Anthropic type** (only if A-P2 adds one): deny `/proc` reads in the Bash policy, mask it in the sandbox if bubblewrap allows, or accept the exposure.
- **D-P1. Networked worker types** (raised 2026-10-18). Some projects have cloud components, both pieces that live in the cloud and pieces that need cloud access, so at least a couple of agent types will need network beyond the model proxy. Open: what `network` grants (full network, a per-type host allowlist, a proxy fleetd runs), how credentials for cloud services reach the sandbox without exposing others, which calls go to `needs-human`, and whether Anthropic types get it too (with A-P2 and A-P4). Until this is answered and implemented, fleetd rejects any type with `network: true` (§6, §12). ESA has parked its per-job `network` option until this project says how to build it (2026-10-18). For the answer: sharing the host's network namespace also opens host loopback services and abstract Unix sockets, which a private `/run` does not cover; the egress proxy that the bootstrap fetch and every Anthropic agent already go through (§4 Bootstrap, §6) is the likely shape, with a per-type host allowlist.
- **A-P6. SPIKE.md §1 and §2**: keep as history with a note, or trim to the facts that still shape the design.
- **N-P1. Issue-chat launcher.** Recommended, and written into §11a: fleetd's own launch. The alternative, cc-gui-mod's `ClaudeCodeHost` as a .NET helper, is only worth having if fleetd must answer dialogs or type into the TUI, which the trusted-cwd rule avoids.
- **N-P2. Starting new work away from a terminal**, rather than in reply to a notification: one standing home session per person; a `claude remote-control` daemon per person, so the Claude app opens sessions on demand (the server then picks their model and prompt); or both.
- **N-P4. Lifecycle and caps**: the idle limit; how many issue chats may be open per person, each a resident `claude` process; whether a closed issue that gets news reopens its chat (`--resume` with `--remote-control`, N-S5) or starts a new one.
- **N-P5. What survives of the MCP front** (§12b) and its upload path, if issue chats and N-P2 cover the second person's remote use. A way to get files from a phone or laptop into a parcel is still needed (N-S6).
- **N-P6. Approvals inside an issue chat**: a plain yes/no the person answers from the app, without the chat's model answering it: a question tool's answer recorded by the mod, or the engine's own permission prompt shown over Remote Control (N-S7).

### To verify

Anthropic agents, at the start of §16 step 2 (the A- spike list):

- **A-S1.** A `setup-token` token in `CLAUDE_CODE_OAUTH_TOKEN` works in `-p` with an empty `CLAUDE_CONFIG_DIR`, `--setting-sources ""` and `--strict-mcp-config`; the `apiKeySource` the init frame reports; the token appears nowhere in stream-json, the transcript or stderr.
- **A-S2.** `--model opus`, `fable` and `haiku` are reachable through it with subscription limits; what a rate-limit response looks like in stream-json.
- **A-S3.** Concurrent `-p` processes on one token behave independently.
- **A-S4.** In bubblewrap in its own network namespace, behind the forwarder and fleetd's proxy: the API is reached through `HTTPS_PROXY`, with stream-json, the wire hook and the usage fields unaffected; which other hosts the engine tries with nonessential traffic off (the proxy's refused log); the environment carries only what fleetd set; no `cc-socks` socket exists with a private `/run` (expected, not yet measured), and `claude -p` runs with a read-only working directory.
- **A-S5.** A tool-less call: whether `--tools ""` is accepted (else `--tools Read` with every call denied), `--max-turns 1`, and a one-shot Haiku process's cold-start cost.
- **A-S6.** `fleet_git_*` run by the mod with `$.process.run` in the sandbox against the read-only git dir, and the wire hook seeing those calls with their input; more generally, that a mod-registered stub tool reaches `PreToolUse` with its full input.
- **A-S7.** Stream-json's usage fields (input, output, cache read and write) suffice for the weighted windows; the retry count and backoff against an outage.
- **A-S8.** Which `CLAUDE_CODE_*` variable drops the Claude Code marker, if it still matters (`CLAUDE_CODE_ATTRIBUTION_HEADER` and `CLAUDE_CODE_SIMPLE` were the candidates).
- On the installed version: `priority: "now"` cancels at the tool boundary; `interrupt`'s behaviour and extra-turn cost; a `hook_callback` withheld for hours (a held approval) is answered cleanly when it finally comes.
- `claude setup-token`: whether its browser sign-in can be completed on another device (a printed link and a pasted code), for the second person's setup.

Issue chats, still open from the 2026-10-17 spike:

- **N-S1.** The second person's login: an issue chat under a second `CLAUDE_CONFIG_DIR` on the same Unix user, run as `fleet` with linger (§2b), pushes to that account's phone and web, and does not appear among the owner's sessions (`sessions/` is per config dir; `cc-socks` is per Unix user).
- **N-S2.** The Claude desktop app on Windows lists Remote Control sessions running on the fleet host and shows their pushes.
- **N-S5.** Long life: the bridge token refresh, a restart of fleetd or the host, `--resume <id> --remote-control` after a reboot.
- **N-S6.** An attachment sent from the Claude app into a Remote Control session reaches it as a file it can put in a parcel.
- **N-S7.** A tool ask in an issue chat is shown in the app, and answering it there works.
- **N-S8.** With the standing instruction, the model stops telling the person a notice was "Not sent" (not yet checked on the phone).
- **N-S9.** The model chosen for issue chats follows the standing instruction as reliably as Haiku did, and a message without the `fleetd:` prefix still gets the default peer caution.
- `--setting-sources user` and `--tools PushNotification` in an interactive Remote Control session: the session still registers and pushes, the mod's `fleet_*` tools survive `--tools`, and no project config loads.
- An issue chat loading the pinned mod by `--plugin-dir` in a config dir where the mod is also installed: which copy loads, or whether both do.
- If the MCP front survives (N-P5), **H-P9**'s upload spike: claude.ai's code-execution sandbox reaching a one-time upload URL on the Cloudflare host; failing that, a claude.ai GitHub connector that can push to the second person's repos, the parcel carrying the repo and ref as a git item. And whether claude.ai has added elicitation for custom connectors.

Elsewhere:

- The `fleet` user (§2b): the owner's push into a group-shared bare clone and `fleet`'s gc after it; `safe.directory` with a trailing `/*`; `SO_PEERCRED` through a native addon in Node 22; the unit's limits holding for bubblewrap children.
- The bootstrap (§4): checked 2026-10-23 (SPIKE.md §11, §13 above) except cargo's `.cargo/config.toml` precedence, which waits for cargo in `fleet`'s home. What it changes in §4 is proposed in BUILD-STATUS (G142–G146).
- Image input to a local model through the router, checked when a vision preset is next resident rather than by a swap.
- Router side, outside this repo: the allocation structure behind `/router`, which fleetd reads only as residency; KV-cache save and restore across swaps keyed on `X-Conversation-Id` (a design card in the router repo, `docs/slot-persistence.md`, not yet scheduled); image generation, TTS and ASR as GPU tenants. Leases, `/status` and keys are deployed (§13). At §16 step 1, with fleetd's key: `/status`'s fields as §5 reads them, against the live router.

## 16. Implementation order

Each step ends with something runnable and tested before the next starts.

1. **fleetd core**: config loading (`accounts/`, `projects/`, `endpoints.json`, `agents/`, `templates/`, `loops.json`, `merge.json`, `policy.json`), the router key file and `fleet router-key set` (the monitors need the key from the start), endpoint discovery and monitors, the SQLite schema (accounts, tasks with root fields, pipelines, attempts and sessions, deps, tool calls, asks, approvals and grants, attachments, parcels, issues, observations, the swap log, usage per account), the template engine (functions, spawn and join, artifacts, user and external checks), the DAG and state machine with the gates and the parked-state resumes, the routing rules (instantiation, retry and escalate by the two trigger kinds, send-back with a target, the ladder, steering, a scope change's delta), the policy evaluator (allow inside the sandbox, the invariant denials, per-type Bash narrowing, the grey zone and its held calls, approval scopes, the streak, citation validation), the client socket API with the peer allowlist (§2b), protocol version, attachment liveness, daemon lock. Fake-endpoint tests.
2. **Agents and git: the ESA integration and the Anthropic launcher, together**, since the policy evaluator, the scheduler and the git acts serve both. ESA half: ESA's side is built and tested (§2a), so this is fleetd's use of it: X1 to X7 first (with R1 to R5, R8), then X8 to X12 (with R6, R7, R9, R11, R12, R14 to R16); the engine's key (`api_key_cmd`, the environment cleared) and the 401 path. Anthropic half: first the §15 A-S spike, then the bubblewrap line in its own network namespace behind the egress proxy (§6), the launch line with the per-type `--system-prompt-file`, the per-account token files and `fleet token set`, the control-protocol host (`initialize`, `hook_callback` answers with pacing and held approvals, `fleet_*` recording, `interrupt`), the stream-json reader (tool calls, usage into the windows), stop and re-run, and the mod's agent role (stubs, `fleet_git_*`). Shared: gate commits and attempt snapshots with `.gitignore` protection and `rollback_to`; the `spec`, `software` and `qa` templates; the integrate, land, merge, bootstrap, resync and cleanup runners with recovery, the bootstrap's fetch and build split, its policy check and the egress proxy (§4 Bootstrap), which the Anthropic line uses too; `fleet project add` and the bare clones (§2b); the pre-judge run; citations and exchange dirs; loop detection; active time with holds excluded; the scheduler (ordering through X3 and X4 with `swap_quantum`, wait classes, pause and stop, per-model limits, the swap log, endpoint outages); replacements from handoffs, including on startup. Ends with one card, its fact sheet written by hand (the fact-gatherer is step 3's), through tests ⇄ judge-tests with a fixed verdict standing in for the judge.
3. **Anthropic agent types end to end**: judge, Fable, Haiku and the producers (fact-gatherer, spec writer, card writer), with a real verdict replacing step 2's fixed one.
4. **mod, client role**: `/fleet on|off` with the per-project memory, the allowlist guard with SendMessage and ListAgents allowed, `prompt.compose` and `tool.describe`, the `fleet_*` tools with the `fleet_assign` schema, `fleet_unseen` and the parcel tools, attach with cwd, account and kind, detach, re-attach on `/clear`, the `session.compact` hook, wake polling and digests.
5. **Issue chats**: first the §15 issue-chat checks (N-S1, N-S2, N-S5 to N-S9, the `--plugin-dir` question); then the launcher (N-P1), the fresh environment and standing instruction, one chat per pipeline or standalone item, delivery through the session socket with the mod as fallback, lifecycle and caps (N-P4), approvals in chat (N-P6); then the second person's account end to end.
6. **UI**: band with the mode, `/fleet` pane and task detail with stale markers, rates, swap share, usage and the merge report, commands, toasts.
7. **Launchers and deploy**: the `fleet` user and `fleet`'s systemd user unit with linger and its limits, `KillMode` left default, so every agent dies with fleetd; `fleet deploy` (fleetd, ESA, the mod, pinned `claude` and `pi`, fd and rg) and the toolchains in `fleet`'s home (§2b); the GitHub tokens and the token-expiry path; `config.example/`. The client mod's push on `create_task` and its fast-forward after a `build` merge (§2b, §4 Merge) belong to step 4.
8. **End to end**: one spec with two cards through the stack on a scratch repo, then the first real task.
