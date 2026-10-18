# Fleet orchestrator — design (merged 2026-10-18, Fable's pass)

Candidate replacement for DESIGN.md. It folds, in order of precedence (later wins), DESIGN.md at 9f9b1ce with its uncommitted 2026-10-11 edits, SPIKE.md, REVIEW-2026-10-11.md, PIVOT-2026-10-11.md, TEMPLATES-2026-10-12.md, HOUSEHOLD-2026-10-16.md, ESA-2026-10-17.md, and PIVOT-2026-10-17.md with RC-SPIKE-2026-10-17.md. Rulings are cited by their source labels (REVIEW Item n, PIVOT Rn, TEMPLATES Rn, HOUSEHOLD Rn, ESA Rn/Xn, PIVOT-17 Rn/Pn/Sn) only where a reader may want the reasoning; the sidecars stay as history. Where two settled decisions met and no source said which wins, this document chose and says so in §17, for the cross-review with the parallel Opus pass.

History in one line: design settled and spiked 2026-10-09 (hub session, local `claude -p` workers); three reviews folded in by 2026-10-10 (no `--bare`, no autocompaction, wire hook); fourth review ruled 2026-10-11 and the hub and warden dropped the same day (every agent a `claude -p` process fleetd hosts); pipelines became templates as data on 2026-10-12; the household (two accounts, wait classes, parcels) added 2026-10-16; non-Anthropic workers moved into the `external-subagents` library and notifications became issue chats over Remote Control on 2026-10-17.

## 0. Terms

One term, one meaning. Grep before reusing one.

- **template**: a named pipeline definition in `templates/<name>.json`. **pipeline**: one instance of a template, rooted at its root task; pipelines nest (a spec's card pipelines are its children). **node**: one task of a pipeline, identified by the template's node id (the task's `kind`). **function**: a node's routing category, one of produce, check, revise, act, spawn, join. **performer**: who carries a node out (an agent type, a judge, a script, the user, an external status).
- **spec**: the document the user approves, and the template that produces it. **card** (work card): the input of one `software` pipeline, a chunk of work sized for a local model. **fact sheet**: the cited facts a card's downstream nodes receive.
- **gate**: a check performed by a judge with `commit: true`; fleetd commits at gates. QA is a check that merge requires, not a gate.
- **integrate**: card branch into the spec branch. **land**: push the spec branch and open a PR, or run the project's build. **merge**: spec branch into the target, on approval. **card complete** / **spec complete**: a card's successful integrate, a spec's merge; status words, not acts.
- **attempt**: one worker's run of one task, and nothing else. A park, a replacement session and a judge's send-back are not attempts. `max_attempts` counts failed attempts.
- **session** / **replacement session**: one engine conversation; a replacement continues an attempt from a handoff. ESA's **relay** is a replacement session. **handoff**: the structured note a worker leaves (`fleet_handoff`), or the one fleetd builds when a worker left none.
- **park**: the task states `needs-approval` and `needs-input` only. **hold**: stopping a running agent at a tool boundary with nothing in flight, costing no model turn (the scheduler's lever, `/fleet pause`, a policy wait). ESA's `paused` job state and "parks the agent" both mean hold.
- **lease**: llama-router's claim on a resident model by one holder; the only sense of the word now.
- **profile**: ESA's bundle of model, thinking level and sampling; the model half of a local agent type. **ESA job kind** (`code`, `research`): never called a task kind.
- **citation**: `{ path, lines, rev, note? }`; a **group** is citations under one short header; a **manifest** is the groups an agent receives. **exchange dir**: a session's read-only mount of cited one-off files. **defect list**: QA's output.
- **account**: one person's Anthropic login and identity in fleetd. **wait class**: the account's tolerance for waiting on the GPU (`patient`, `urgent`); never the per-task `priority`.
- **wake**: an event that reaches a person. **digest**: the batched text a wake delivers to a chat. **issue chat**: an interactive Remote Control session fleetd opens about one wake. **parcel**: work sent from one account to the other for human review.
- **wait** (not hold): a bounded delay fleetd applies to its own answer, such as pacing.

## 1. Goal and principles

A Claude Code mod plus a local daemon that run an agent fleet for a household of two accounts. The chat session discusses and assigns; fleetd runs templates over a fleet of agents, some on Anthropic models, most on local models behind llama-router.

- **The chat does not do the work.** In orchestrator mode a tool allowlist enforces this; the chat keeps the normal Claude Code SendMessage group for its own purposes outside fleetd (PIVOT R1).
- **Templates are data.** A pipeline is an instance of a template; routing acts on node functions, never on software step names. The software process is a stack of templates (spec, software per card, qa); other domains (book, book review, audiobook, image) are further templates on the same mechanics, local models where possible (TEMPLATES R1, R2, R13).
- **Two agent backends, one host.** Anthropic agents (judges, Fable, Haiku calls, the read-only producers) are sandboxed `claude -p` processes on the account's own token, hosted by fleetd over their pipes. Non-Anthropic workers are jobs of the `external-subagents` library (ESA): pi agents in bubblewrap behind a per-job model proxy, run by an ESA engine inside fleetd's process. fleetd never calls a model (PIVOT §1, ESA R1, R3).
- **Every agent gets only the tools, MCP servers and skills its type declares.**
- **Approvals are human-only.** No model, chat or judge, answers a permission ask. (A decision-model rung is a later phase, §12b.)
- **Only the chat is long-lived** from a person's point of view. A worker is one attempt; judges and the other Anthropic agents are stateless over the task store; an issue chat lives as long as its issue.
- **Routing is code.** fleetd instantiates templates, retries and escalates by rule, and walks a fixed ladder. Haiku is called only for text that needs no judgement: digests and an agent-type choice among candidates. A worker's question goes to the project judge, never to Haiku or a rule (REVIEW Item 13).
- **The sandbox is the control; permission asks are for what reaches past it.** A worker in bubblewrap cannot reach the person's files, credentials, network, git refs or fleetd, so almost every call is allowed by construction and a person is asked only about landing and merging, what a `network` type does, and what a type's owner marks grey.
- **One policy, one audit trail.** fleetd's evaluator judges every tool call in the fleet; two enforcement points apply its verdict: the wire `PreToolUse` hook for an Anthropic agent, ESA's per-call policy hook (X1) for a local worker. Every call and result is logged.
- **Workers never move a git ref.** fleetd commits at gates and runs integrate, land and merge; only an approved merge touches the target branch.
- **Agents exchange citations, not content** (TEMPLATES R15). An agent reads what it judges it needs from its worktree and its exchange dir.
- **Results reach people as digests, never raw transcripts.** When the fleet has something for a person, Claude raises the notification itself and tapping it opens a chat about exactly that thing. One surface for both people; no separate app, no messaging platform (PIVOT-17 R1, R2).
- **Her side is frictionless** (HOUSEHOLD R9). Nothing fleet-specific to type or remember, plain-language yes or no, engineering questions routed to him.

## 2. Topology

```
 chat sessions and issue chats, per account        fleetd (Node 22 daemon, one per household)
 ┌──────────────────────────────┐   socket      ┌──────────────────────────────────────┐
 │ fleet mod (client role)      │◄─────────────►│ template engine, routing rules       │
 │  allowlist guard (opt-in)    │               │ task store (SQLite), parcels         │
 │  fleet_* tools, pane, band   │               │ scheduler: own order, wait classes   │
 │  ask answering, digests      │  PTY launch,  │ policy evaluator (one for all)       │
 │ issue chat: --remote-control │◄──────────────│ Anthropic launcher (claude -p, bwrap)│
 │  + PushNotification          │  peer socket  │ ESA engine (library, in process)     │
 └──────────────────────────────┘               │ endpoint monitors, usage windows     │
                                                │ gate commits, snapshots, integrate,  │
                                                │  land, merge, bootstrap, cleanup     │
                                                │ accounts, token files               │
                                                └──────┬───────────────────┬───────────┘
          stream-json + wire PreToolUse hook           │                   │ ESA: lease, per-job proxy
                                                       ▼                   ▼
 ┌──────────────────────────────────────┐   ┌──────────────────────────────────────────┐
 │ Anthropic agent: claude -p in bwrap  │   │ local worker: pi in bwrap (an ESA job)   │
 │  judge, Fable, Haiku call,           │   │  proxy → llama-router (localhost:11434)  │
 │  fact-gatherer, spec and card writer │   │  policy hook (X1), event stream (X2)     │
 │  CLAUDE_CODE_OAUTH_TOKEN (account)   │   │  relays, holds and leases are ESA's      │
 │  mod (agent role): stubs, fleet_git_*│   │                                          │
 └──────────────────────────────────────┘   └──────────────────────────────────────────┘
   egress to api.anthropic.com only           llama-router: resident models across GPUs;
                                              its leases arbitrate every client
```

- **fleetd** is global: one per household, daemonized, outlives mod reloads and sessions. It owns the SQLite store, the template engine and routing rules, the scheduler, the policy evaluator, both agent backends, the pending-asks queue, the accounts and their token files, every git write (gate commits, snapshots, integrate, land, merge, cleanup), the parcels, and the issue chats it launches. It never calls a model: Anthropic requests go from `claude -p` processes to the API, local requests from pi through ESA's proxy to llama-router; fleetd reads the router's status routes only. Every agent is its child and dies with it; stateless agents are re-run, workers are replaced from their handoffs.
- **Anthropic agents** are `claude -p` processes fleetd launches inside bubblewrap, one per call or judgement, with the account's `CLAUDE_CODE_OAUTH_TOKEN` in the environment and network left shared so the engine reaches the API; no `ANTHROPIC_BASE_URL`, no forwarder. They speak stream-json on their pipes to fleetd, which is the host of their control protocol: it registers a wire `PreToolUse` hook at `initialize` and answers every `hook_callback` with the evaluator's verdict. No socket is mounted and the mod's `fleet_*` tools are stubs whose inputs fleetd records from the hook. Not `--bare`: it disables the wire hook (SPIKE.md §6). Isolation is an empty per-session `CLAUDE_CONFIG_DIR`, `--setting-sources ""`, `--strict-mcp-config` and the sandbox's tmpfs home. Launch line in §11a.
- **Local workers** are ESA jobs. fleetd links `external-subagents/core` and calls its `Engine` directly, no MCP between them. ESA takes the router lease, runs pi (`pi --mode rpc`) in bubblewrap with a per-job model proxy as its only network route, relays to a fresh session when the context runs out, lets the agent ask its caller questions, and returns a small result. What fleetd needs beyond ESA v0.1 is added to ESA as library features (§4 of ESA-2026-10-17.md, X1–X12), never built around it in fleetd. ESA's `esa-mcp` wrapper is out of scope for the fleet.
- **chat sessions** are thin clients. Several may attach; none is special. A chat mod attaches with its `$.session.id()`, cwd and account, and re-attaches whenever that id changes (`/clear` and `/new` fire `session.end` with `reason: 'clear'` and no `session.start`, so the mod re-reads the id on the next `turn.start`). fleetd maps the cwd to a project (`git rev-parse --git-common-dir`, so a linked worktree maps to its repo; or none). Chat scope is global. Orchestrator mode is off until `/fleet on` and remembered per project (§9); the `fleet_*` tools, pane and band work in either mode. Wakes are pulled: the chat mod polls fleetd (§11). An attachment is live while it polls; one that misses `policy.json`'s number of poll intervals expires, and `session.end` detaches cleanly.
- **issue chats** are chat clients fleetd launches: an interactive `claude --remote-control "<title>"` on the fleet host, on the person's own login, in a PTY, with the client mod loaded and a first prompt carrying the issue. The session explains it in plain words and calls PushNotification; the push reaches the person's phone and claude.ai, and tapping it opens the session. Later news about the same issue goes into the same chat; a new issue gets a new chat (PIVOT-17 §3). This is the away-from-terminal surface for both people and her primary one.
- **accounts**: fleetd serves two, each with its own Anthropic login (a `setup-token` token for agents, a login config dir for issue chats), wait class, names and neutral trusted folder (§12). A pipeline root carries its requester's `account`; every Anthropic session of that pipeline runs on that account's token; local capacity is shared but ordered by wait class (§5). Parcels are the only path between accounts; SendMessage stays within one person's own sessions (HOUSEHOLD R7). Subscription standing: each account's agents and issue chats run on that person's own login, started locally by fleetd and used by that person, inside the working rule in `~/.claude/user-memory/subscription-third-party-apps.md` (the 2026-10-07 help page allows `claude -p` and local harnesses on a subscription). fleetd never holds session credentials for a non-Claude-Code client, which is why the `claude remote-control` daemon's bridge API is not driven from fleetd (RC-SPIKE-2026-10-17.md).
- **Why these processes.** An engine process holds what fleetd must not: the credential and the model loop. fleetd holds what no engine process can: a socket (nothing in `$` accepts a connection), real storage (`$.store` 4 MiB, `$.fs` 4 MiB per file, no append), processes and git operations that outlive a mod reload, and the schedule across all of them. ESA is a library because the harness, sandbox route, relays and leases are shared with Claude Code's own delegation.
- One mod codebase, role from `userConfig`: `client` or `agent` (PIVOT R5; ESA made the per-type hook switches moot, §6).
- **Work isolation.** One git worktree per card pipeline on branch `fleet/<root-task-id>`, created from the spec branch when the card becomes ready so it sees the cards integrated before it; its nodes work there in DAG order. One worktree per spec pipeline holding the spec branch `fleet/spec/<id>`, created from the target branch, where integrate runs; this replaces the per-repo integration worktree. Workers cannot commit: the repo's git dir is mounted read-only (verified, SPIKE.md §5). A card assigned straight from chat gets an implicit, already approved spec parent holding that one card.

## 3. Roles and models

| Role | Model | Lifetime | Scope | Runs where |
|---|---|---|---|---|
| chat | user-set (default Sonnet 5.5) | the session | global | chat session main loop; issue chats likewise |
| routing | none: fleetd rules over the store | per event | global | fleetd (§4 Routing) |
| Haiku text | Haiku | one process per call | global | `claude -p --max-turns 1`, no tools, in bwrap |
| project judge | Opus class | stateless, per judgement | project | `claude -p` in bwrap, Anthropic environment |
| general judge | Opus class | stateless, per judgement | global | same |
| escalation | Fable | per escalation | project | same |
| fact-gatherer, spec writer, card writer | Opus class | per node, read-only | project | same (TEMPLATES R3) |
| integrate, land, merge, bootstrap, QA checks | none: fleetd scripts | per run | per repo | fleetd child process; outcome in the task store |
| local workers (test-writer, implementer, reviewer, fixer, triage, QA runner, …) | per agent type, through an ESA profile | one attempt, possibly several sessions | project | ESA job from fleetd: pi in bwrap, profile from the type |
| user | — | per check | account | a check by `user` is an approval (spec, merge, steer, pick) |
| external | — | per check | — | a polled outside status (a PR's CI); the node has no active time |

Agent type sets the model: an Anthropic type names the model, a local type names an ESA profile. The attempt record carries the resolved `endpoint/model` (and profile) it ran on, and the account, for audit and accounting; the task record's `model` is only an explicit override. The task may carry `judge: project | general`; by default the project judge judges a task with a project and the general judge one without.

Haiku makes no judgement calls and no routing decisions and answers no question from a worker. Project judge: Read, Grep, Glob scoped to the project, `fleet_git_*`, and whatever store records fleetd put in its exchange dir. General judge: the same, unscoped. Workers: per type (§6).

Local characterization, to tune from the swap log and review outcomes (§5):

| Model | Role | Notes |
|---|---|---|
| Qwen3.8-Flash-Next | smartest local: tests, review, triage, hard implement | ~2x the speed of 27B; the slow one to swap to |
| Qwen3.6-35B-A3B | fast implementer, cheap review | reasoning fixed `high` |
| Ornith-1.5-35B | implementer | stronger than A3B, a little slower, still faster than the rest |
| Qwen3.8-27B | fixer; image input | ~1k tok/s prefill, ~40 tok/s decode; quick to swap to |
| Qwen3-Coder-Next | unused | slow, weak |

One capable model is resident at a time today; context lengths and the resident set come from discovery, not from config.

## 4. Task model

### Record

```
task {
  id, project, account, template, root, parent?, pipeline_parent?, deps[]
  kind: <the template's node id>  function: produce | check | revise | act | spawn | join
  agent_type, model?, judge?: project | general
  state, attempt, max_attempts, priority
  worktree, branch                        -- the pipeline root's
  input, artifacts_in[], artifacts_out[]  -- named artifacts the template declares
  budget { active_ms }
  created_by: chat | fleetd | judge | task:<id>
  artifacts[], handoff, citations
  timestamps
}
root fields {
  spec, acceptance, card                  -- what the pipeline is about
  rounds { test, review, qa, ... }        -- counters named by the template
  last_gate_commit
}
```

`max_attempts`, the round limits, the active-time limit and `priority` default from `policy.json` and can be set per task at `fleet_assign`. `artifacts[]` is written by fleetd, which indexes the task's artifact dir (§8) at every attempt end. `priority` orders work within one model's ready work of one wait class and means nothing else (HOUSEHOLD R1).

### States

`queued → ready → assigned → running → {done | failed | dep-failed | needs-input | needs-approval | escalated | cancelled}`

- `ready` when all deps are `done`; `dep-failed` when a dep failed and the routing rule has not yet resolved it (REVIEW Item 28: the state was `blocked`, which is also a handoff outcome; the outcome keeps the word since ESA X6 fixes the outcome set).
- `needs-input`: the worker asked a question (`fleet_ask`) and waits for the answer, which climbs the ladder (Escalation, below). Wakes a person only when the question reaches the user rung. Returns to `running` when the answer is delivered.
- `needs-approval`: a grey-zone tool call, or a check by `user` (spec approval, merge approval, steering, a pick) awaiting a human. A tool ask is shown in the pane, not a wake unless aged past `policy.json`'s threshold; a user check is a wake. Returns to `running` on the answer, with the worker told the verdict either way; a denied call is still the worker's turn to handle. Neither parked state has a timeout.
- `escalated` is transient and carries the trigger. The ladder resolves it by creating new nodes or by a human decision, and the escalated task then ends `cancelled` (superseded) or returns to `queued` (retry). A task sent back by a check is not escalated: the send-back is a new `queued` node whose deps point at the check node.
- `done`, `failed` and `cancelled` are terminal for a task. A `failed` attempt under `max_attempts` returns the task to `queued`.

### Templates

A template lists its nodes; each has a **function** and a **performer**, declares named artifacts in and out, and names which checks can send work back to which nodes and which round counter that uses.

| Function | What routing does with it |
|---|---|
| produce | runs, then the next node; failure retries under `max_attempts`, then escalates |
| check | ends with accept, send-back naming a target the template allows, or escalate; a send-back appends the target node and counts the named round; rounds exhausted escalates |
| revise | a produce node that carries a check's notes and loops back to that check |
| act | a mechanical step with side effects (commit, integrate, land, merge, build); no model unless its script runs one |
| spawn | instantiates a child pipeline of a named template per item of a produced list (cards, chapters), with the list's deps as pipeline deps |
| join | waits until every child of a spawn is closed or cancelled; a child that escalated holds the join |

Performers: an agent type (local or Anthropic), `judge` (project or general), `script:<name>`, `user`, or `external:<name>`. A check by a judge with `commit: true` is a gate. A check by `user` is an approval, which can be standing or given ahead of time (R7 below). A check by `external` is a wait fleetd polls. fleetd stores declared artifacts in the task's artifact dir and puts a node's inputs in its first turn as a citation manifest (§4a). Every template's workspace is git, a fleet-private repo when the project has none, with large binaries in the artifact dir and a manifest committed (R20). Any template can be assigned directly.

**The software stack.** Requirements come from the user and are refined in chat; they are not a template. The chat assigns them to `spec`; the spec comes back to the user for approval; from approval on the stack runs on its own until something needs the user (TEMPLATES R2).

```
 chat: requirements, refined with the user
   │  fleet_assign { template: spec, input: requirements }
   ▼
 spec: draft ─► approve (user) ─► decompose into cards ─► check-cards (judge)
   │                                                         │
   │     spawn one `software` pipeline per card, card deps ─► pipeline deps
   │       software: facts → tests ⇄ judge-tests → implement → review ⇄ fix
   │                 → pre-judge test run → judge-card → integrate (card complete)
   │                                                         │
   └── join ─► land (push + PR, or build) ─► spawn qa ─► join ─► defects?
                 ─ yes ─► triage ─► decompose the kept ones ─► check-cards ─► spawn … (rounds.qa)
                 ─ no ──► merge approval (user, R7 mode) ─► merge (spec complete)
```

`software`, per card (TEMPLATES R3):

| Node | Function | Performer | Note |
|---|---|---|---|
| facts | produce | fact-gatherer (Opus class, read-only) | writes the fact sheet (R5) |
| tests | produce | test-writer (Flash-Next) | |
| judge-tests | check, gate | judge | sends back to `tests` or `facts` (R4); counts `rounds.test` |
| implement | produce | implementer (A3B or Ornith) | |
| review | check | reviewer (Flash-Next) | runs the tests as part of its job; sends back to `fix`; counts `rounds.review` |
| fix | revise | fixer (27B) | returns to `review` |
| pre-judge | check | `script:test` (`merge.json` test command) | red appends `fix` by rule, counts a review round; judge-card is called only on green (REVIEW Item 24) |
| judge-card | check, gate | judge | sends back to `fix`; counts `rounds.review` |
| integrate | act | `script:integrate` | into the spec branch; conflict or red unit tests → `fix` (R18) |

- **The fact sheet** (R5) is structured and cited: files, signatures, conventions, fixtures and the test command, each with a `path:line`, so a judge can check it cheaply and a local worker can trust it. Every downstream node of the card gets it in its first turn. A `fleet_ask` from a downstream node is a fact the sheet missed: fleetd counts these per card and the pane shows the rate per fact-gathering type, like nudges, so the fact-gathering prompt is what gets tuned.
- **judge-tests sees the fact sheet** and its send-back names its target; a send-back to `facts` re-runs `tests` after it; both count `rounds.test` (R4).
- **Review ⇄ fix** is routed by rule: a reviewer's handoff `review: changes` appends `fix` then `review`. `rounds.review` exhausted at the reviewer escalates like any check; the ladder's first model rung, the project judge, then sees the review history and decides (REVIEW Item 9's intent, through the generic rule).
- **Card scoping** is guidelines and guardrails applied by check-cards, not a calculation (R9, R23): one observable behaviour change or one behaviour-neutral refactor, never both; acceptance the test writer can turn into tests from the fact sheet alone; within one module boundary where possible; no unrelated cleanup; dependencies on other cards stated. Signals that feed the guidelines, never gates: a replacement session during implement, review rounds exhausted, judge-card notes of work outside the card's scope, a diff touching files the fact sheet never cited (fleetd flags these to judge-card). Legitimate out-of-scope work is judge-card's call and also counts against the fact-gathering type's miss rate.
- **Cards** with no deps between them run in parallel and integrate in completion order (R20).

`spec`: draft (produce, Opus-class spec writer) → approve (check by user; send-back to draft) → decompose (produce, Opus-class card writer, out `cards[]` with deps) → check-cards (check by judge against the scoping guidelines; send-back to decompose) → spawn `software` per card → join → land (act) → spawn `qa` → join → merge approval (check by user) → merge (act). A spec revision after approval (R8): a clarification that keeps scope and acceptance is recorded and listed in the merge report; a change to scope or acceptance goes back to the user for re-approval and pauses the spec's cards that have not yet integrated.

`qa`: wait for the PR's CI (check by `external:ci`) or the local build (act), then a QA run (produce, a local type with the project's QA commands and the full test suite), out a defect list. QA runs once per spec, at the join, never per card. Defects are triaged (R19) by a local Flash-Next type, escalating to the project judge, then Fable: in scope → a card; spec gap → a spec revision under R8, so the user; duplicate → folded; flaky or environment → one QA re-run, kept if it fails again; won't fix → listed in the merge report with the reason. Kept defects go back through decompose and check-cards as new cards, bounded by `rounds.qa`. The user does not see the defect list before new cards start; the triage summary goes in the merge report.

Sketch of `templates/software.json` (shape only; the schema is settled in implementation):

```json
{
  "name": "software", "input": "card", "workspace": "git",
  "nodes": [
    { "id": "facts", "function": "produce", "by": "fact-gatherer", "out": ["fact-sheet"] },
    { "id": "tests", "function": "produce", "by": "test-writer", "in": ["card", "fact-sheet"] },
    { "id": "judge-tests", "function": "check", "by": "judge", "commit": true, "send_back": ["tests", "facts"], "rounds": "test" },
    { "id": "implement", "function": "produce", "by": "implementer", "in": ["card", "fact-sheet"] },
    { "id": "review", "function": "check", "by": "reviewer", "send_back": ["fix"], "rounds": "review" },
    { "id": "fix", "function": "revise", "by": "fixer", "returns_to": "review" },
    { "id": "pre-judge", "function": "check", "by": "script:test", "send_back": ["fix"], "rounds": "review" },
    { "id": "judge-card", "function": "check", "by": "judge", "commit": true, "send_back": ["fix"], "rounds": "review" },
    { "id": "integrate", "function": "act", "by": "script:integrate", "on_conflict": "fix" }
  ]
}
```

Other domains, in outline (TEMPLATES §6; book review is the first non-software template, R20): **book** (outline → approve → bible → spawn `chapter` per entry, each depending on the previous → join → assemble → read-through (judge) → steer (user; notes become revise nodes, an outline change follows R8); `chapter`: brief (Opus class, the fact sheet's counterpart) → draft → review ⇄ revise → judge → bible update → integrate); **book review** (split → spawn notes per chapter → join → write the review → check); **audiobook** (narration script → approve the lexicon → per chapter: synthesise (`script:tts`) → technical checks against a platform profile → ASR round-trip → verdict → join → assemble → approve; uploading is the user's; ACX's published numbers are the default bar, R22); **image** (brief → prompts → generate N (`script:image`) → vision check → pick (user) → finalize). TTS, ASR and image generation become llama-router GPU tenants in the router project, not fleet work (R21); the audiobook and image templates wait on it.

### Routing

Routing is code in fleetd, driven by the state machine over node functions, and never a model call:

- `fleet_assign { template }` instantiates the template; `fleet_assign { task }` creates one node of the given kind, type and deps.
- A produce or revise node's failed attempt under `max_attempts` requeues the task from the failed attempt's tree and handoff; at `max_attempts` the task escalates.
- A check's send-back appends the named target node and counts the named round; rounds exhausted escalates.
- An integrate conflict or red unit-test run goes to the losing card as a conflict list for a `fix` node (R18), never to a judge. A merge-time conflict (the target moved after QA, R12) goes to the project judge.
- A `fleet_ask` goes to the project judge, the first model rung of the ladder; fleetd never classifies a question. A `fleet_escalate` and every rule-triggered escalation enter the ladder at fleetd, whose rules act on the structured trigger only.
- Agent-type choice is fixed by the template or the assignment; under steering (§5) the type's `local_equivalent` is substituted by rule, and only an ambiguous choice (several candidates) is put to Haiku.

Haiku is called for two things only, each a tool-less one-shot `claude -p` with a fixed input budget (§7): a digest for a person and an agent-type choice between candidates fleetd lists. Neither moves a task. The hub validates nothing now; fleetd validates a type choice against its candidate list, retries an invalid reply once, then takes the first candidate.

### Commits and snapshots

Workers never commit. fleetd commits at gates, with a message built from the task record (pipeline, node, task ids, the judge's notes), always with an explicit `GIT_DIR` and `GIT_WORK_TREE` from its own records, never the worktree's `.git` file, which a worker could have rewritten.

Every attempt's end, every park and every spec-revision reset is also snapshotted, off the branch: fleetd adds the tree to a temporary index (`GIT_INDEX_FILE`, `git add -A`, which respects `.gitignore`), runs `git write-tree`, and `git commit-tree` onto the branch head, stored as `refs/fleet/<root>/<task>/<attempt>/<seq>`, where `seq` counts the snapshots of one attempt so a repeated park never collides. Because `.gitignore` governs what a snapshot and the loop detector see, policy denies a worker's file-tool writes to any `.gitignore` as it does to `.git`; and since Bash paths are unchecked by design, fleetd also checks at every snapshot: each `.gitignore` is diffed against the root's `last_gate_commit`, a changed one is restored from that commit into the temporary index before `git add -A`, and the attempt records a policy violation (REVIEW Item 5). Snapshots are a failed attempt's rollback point and the diff between attempts a judge is shown (cited, §4a); the same write-tree is the loop detector's file-tree hash. They are deleted with the pipeline. A retry starts from the failed attempt's tree with its handoff, unless a judge's verdict carries `rollback_to: <snapshot ref | gate>` (Item 12); choosing a rollback is a judgement call, never a rule's. Under ESA the pipeline worktree is fleetd's and the job runs in it without committing (X5, ESA P1), so this section is unchanged for local workers.

### Integrate, land, QA and merge

| Act | What it does | Approval |
|---|---|---|
| integrate | the card branch into the spec branch in the spec's worktree: recovery (`git merge --abort` if `MERGE_HEAD` exists, `git reset --hard` if dirty), `git merge --no-commit`, the unit tests (`merge.json` `unit_test`) in the sandbox, commit if clean. A card pipeline closes on success (card complete). | none; conflict or red → conflict list to the losing card (R6, R18) |
| land | `pr`: push the spec branch, open or update the PR. `build`: run the project's build command, output to the artifact dir as `build-ref` | none |
| merge | after QA passes: if the target moved, merge the target into the spec branch and run QA again (R12; a conflict there goes to the project judge). `pr`: merge the PR (`gh pr merge`), or detect that the user merged it on the forge by polling and treat that as the approval (R14). `build`: the fast-forward below | the R7 mode |

**Conflict list** (R18): fleetd merges the spec branch into the losing card's branch in that card's worktree and leaves the markers, since that worktree does not otherwise have the winning card's changes. The list has one group per conflicting file citing the marker ranges, plus the winning card's text and diff as one-off files in the exchange dir. A clean merge whose unit tests fail sends the test report instead. The card then runs fix → review → integrate, skipping pre-judge and judge-card; review asking for changes twice sends the work to judge-card. The fix counts a review round, so a card that keeps losing races escalates. If QA keeps finding defects introduced by conflict resolutions, the full loop through judge-card is the fallback.

**Merge approval modes** (R7): **standing** (`merge.json` `approval: standing`: merge on QA pass, no ask); **ahead of time** (`/fleet approve <spec>`, the chat or the pane, at any point before QA passes); **report** (the default: fleetd builds a report with the spec, cards, judges' notes, the clarifications recorded under R8, QA results, the triage summary and a diff summary, and merge waits in `needs-approval`; the user may ask questions first, which the chat answers from the record or by assigning a read-only question task). QA passing is required before merge and never skips.

**Fast-forward merge** (`build` mode): fleetd checks that the spec branch contains the target (`git merge-base --is-ancestor`); if not, R12 applies. It finds the checkout with the target checked out (`git worktree list --porcelain`) and runs `git -C <checkout> merge --ff-only <spec branch>` only when `git status --porcelain --untracked-files=no` is empty; otherwise it changes nothing and says a fast-forward is possible once the tree is clean. When the target is checked out nowhere it moves the ref itself, `git -C <repo> update-ref refs/heads/<target> <spec head> <old head>` (Item 26). It never touches a dirty tree, never makes a non-fast-forward merge in the checkout and never switches a branch; every command is `git -C` and fleetd's own working directory never changes.

### Bootstrap

A fresh worktree has no dependencies or build cache, and the sandbox has no network, so `merge.json` names a `bootstrap` command per repo (`npm ci`, `cargo fetch`, …) and the package caches it needs. fleetd runs it on creation of every pipeline worktree, inside the same bubblewrap mounts as a worker but with network and the named caches bound writable. Its output is a report under the root task; a failing bootstrap fails a card's root before any attempt starts and a spec worktree's first integrate. Workers' own test runs stay offline. Worktrees share the repo's refs and objects, so nothing is fetched.

### Cleanup

A card pipeline closes when it integrates; a spec pipeline closes when it merges or its root is cancelled. On close fleetd removes the worktree (`git worktree remove --force`), deletes the branch, prunes `refs/fleet/<root>/*`, and deletes the agents' per-session config dirs and ESA job dirs; the tasks' artifact dirs stay for `policy.json`'s `retention_days`. A pipeline with no state change for `stale_days` is marked stale in the pane and, after a wake naming it, cancelled by fleetd. A pipeline waiting on a human is never stale: the stale rule skips one with a task parked in `needs-approval` or `needs-input` or a check by `user` outstanding, and the pane shows its age instead (Item 1; a steered book stays open for a long time). `/fleet gc` runs both passes on demand.

### Escalation

One ladder for a worker's question and for an escalation alike: fleetd rules → project judge → Fable → user. A question starts at the judge; an escalation starts at fleetd, whose rules act on the trigger (retry, send-back, steer) and pass what they cannot settle to the judge. The judge answers, marks it user-only and skips Fable, or passes it to Fable; Fable answers or passes it to the user. A reviewer is never a rung. Rounds exhausted at a gate escalates one rung above that gate's judge, so to Fable.

Two kinds of trigger (Item 3): **attempt failures**, retried under `max_attempts` and then escalated: a `gave-up` handoff, the active-time limit, loop detection, process death without a handoff. **Direct escalations**: `fleet_escalate`, a `blocked` handoff, rounds exhausted, attempts exhausted, a merge-time conflict. A context overrun is neither: it takes the replacement path from a handoff built from the session (§7, Item 2). An endpoint outage is neither (below).

A **spec flaw or a nontrivial architecture call**, raised by a worker (`fleet_escalate`), a reviewer or a judge, goes up the ladder as a spec revision. The judge or Fable settles it as a clarification where scope and acceptance hold (R8: recorded, listed in the merge report); a change to scope or acceptance always reaches the user. The verdict or answer carries the revision: `fleet_verdict { decision: spec-revision, spec, acceptance, carry_snapshot }` from a judge or Fable, `fleet_answer` with the same fields from the user (Item 11). fleetd updates the root, resets the card's rounds (§17), snapshots the worktree, resets it to `last_gate_commit` and appends a fresh `tests` node; committed tests are revised, not discarded. With `carry_snapshot: true` the abandoned work's diff is cited in the restarted implement task's first turn.

**Wakes** (what reaches a person, through a digest to a live chat and an issue chat, §7): an escalation or question reaching the user rung; a check by `user` becoming due (spec approval, merge approval in report mode, a steer or pick); a completion: spec complete, or a directly assigned pipeline reaching `done`, `failed` or `cancelled` (Item 17); a tool ask or user check aged past `policy.json`'s threshold; a pipeline going stale; the Anthropic hard cap or an endpoint down (§5); a wait-class message (§5); a parcel arriving (§10). On her pipelines the grey-zone asks and the engineering questions reaching the user rung go to him; she gets only plain decisions about her own work (HOUSEHOLD R11).

**Endpoint outages** (Item 15, PIVOT §6): an endpoint error is never the worker's outcome. On a request failure that outlasts the SDK's retries (10 from 530 ms, seen 2026-10-11), an authentication failure, or ESA reporting the router unreachable, fleetd holds the attempt with reason `endpoint`, stops launches on that endpoint until its monitor sees it up, and then resumes or replaces from the session's handoff. An authentication failure on an account marks that account's Anthropic endpoint down with the reason and wakes the person: the token needs renewing.

Defaults, all in `policy.json`: `rounds.test` 3, `rounds.review` 3, `rounds.qa` 2, 2 attempts per task, 45 min of active time per local task. Active time is the time the endpoint spends serving the task's requests plus the task's own tool runs; queueing, swaps, holds and parks do not count. For a local worker fleetd measures it from ESA's request events (X2); for an Anthropic agent from stream-json; queueing inside a request is estimated from the router's status at the time. It is a budget against runaway work, not billing.

### Loop detection

From every tool call with its normalised input and result, in order: ESA's event stream (X2) for a local worker, the stream-json transcript for an Anthropic agent.

- A call sequence (names + normalised inputs) of length 1 to k repeated r times in a row while the worktree's file-tree hash stays unchanged; fleetd recomputes the hash after every call that can change files with `git write-tree` over a temporary index. This covers a repeated call, an Edit that changes nothing, and a test loop with no fix between; re-running tests after a real edit is not a loop.
- Same tool error N times in a row, denies included.
- Thinking or output run past 16k tokens with n-gram repetition above a threshold.
- No new artifact or diff over X minutes of active time (backstop).

On trigger every further call for that task is denied with a reason telling the worker to stop and hand off, the stop sequence runs, and the attempt fails with the trigger when it ends; the scheduler then retries or escalates. Thresholds (k = 4, r = 3, streak 4, 10 min; starting values) and the n-gram window live in `loops.json`.

### Stop sequence

Used by loop detection, `/fleet stop` and `/fleet pause` (§5) and a cancel. A kill without a handoff leaves the next attempt nothing, so the order is: ask for the handoff, let the turn end, then end the process.

- **Local worker**: `engine.stop(job, { handoff: true })` (X9), which reuses the relay path's handoff request and returns the handoff text, with a handoff built from the session file after a deadline.
- **Anthropic agent**: a judge or producer has no handoff to collect; a cancelled one gets the `interrupt` control request on stdin (the turn ends mid-generation, the process survives), then `SIGTERM`, then `SIGKILL`, and its output is discarded. Its stateless run is simply re-run later if still wanted.

## 4a. Citations and the exchange dir

A citation is `{ path, lines: [[from, to], …], rev, note? }`. Citations travel in groups under a short prose header capped by `policy.json`'s `citation_header_words` (40 to start); a manifest is one or more groups and is what goes in and out of every agent (TEMPLATES R15, R16).

- **In.** A session's first turn carries the manifest: headers, then for each citation the file name, ranges, note and line count, never the content. Project files are read in the worktree, already a frozen copy of the project at its branch; fleetd copies nothing for them. One-off files git will not hold (a test report, a conflict diff, QA logs, the diff between two attempts, store records a judge needs) are copied into the session's **exchange dir**, mounted read-only in the sandbox at a fixed path, and cited there.
- **No translation.** Line numbers may drift after a file is edited; the header, file name and note carry enough to find the place again. fleetd checks at delivery whether the cited blob changed since `rev` and marks the citation "changed since cited".
- **Out.** `fleet_handoff`, `fleet_ask`, `fleet_answer`, `fleet_verdict` and `fleet_escalate` carry `citations` (groups). The agent cites worktree-relative paths, or a one-off file it wrote to its artifact dir, which fleetd copies to the receiver's exchange dir. fleetd pins `rev` to the tree it snapshots at that call, and validates every group at the policy hook (header within the cap, file exists in that tree, ranges in bounds), denying a call that fails with a reason naming what failed, so the agent corrects it in its own turn.
- **Non-text** (R24): audio cites `seconds` in place of `lines`; an image citation is the whole file, with an optional `region` in fractions, cropped by fleetd into the exchange dir and never below the receiving model's `vision.min_px`; a generated image carries a sidecar with its profile, prompt and seed.
- The oversized-result rule (§7) guards an agent's own tool calls; this guards what others hand it.

## 5. Scheduler

Endpoints are the unit of capacity. The local endpoint is llama-router (`localhost:11434`), a semi-custom front-end over llama.cpp (not Ollama, not llama-swap) that runs one llama-server instance per resident model and routes by model name. Workers reach it only through ESA's per-job proxy; fleetd reads it for monitoring only: `/router` (residency: which models are on which port, the GPUs and their state, `loading` for a swap in progress; GPU 1 is the iGPU), `/status` (per-instance slot occupancy and phase, queue depth per model; shape to settle, §15), each instance's `/props` and `/slots` (`n_ctx`, `total_slots`), `/v1/models`. Swapping, eviction and queueing are the router's; fleetd never calls a load or unload route.

- **Leases arbitrate the GPU** (ESA R4). The router's leases are the one point every client passes through: fleetd, interactive pi sessions, `esa-mcp` while it lasts, the user's own requests. A swap happens when a lease needs a model no GPU it may use can hold beside the live demand. fleetd keeps the decision of which of *its own* work runs next and acts on it through ESA: hold and release a job (X3), keeping or giving up its lease by a flag, and one caller-supplied lease per model across fleetd's jobs (X4), so fleetd's internal order is never fought out in the router's queue. Until the router's lease implementation lands ESA runs advisory, so fleet and chat delegations are not arbitrated against each other (§15).
- **Resident set.** As many models as the router's allocation allows; two models on different GPUs run side by side with no swap. The scheduler groups ready work by what has to share a GPU.
- **Wait classes** (HOUSEHOLD R1–R5). The account's wait class, `patient` (him) or `urgent` (her), orders GPU use by how much each person minds waiting, never by use. Each class has a max wait in `policy.json` (`urgent` 5 min, `patient` 30 min to start; both will move): a class's wait is the wall time its ready work has been kept off the GPU, by a hold or by not being launched; it ends when the work is running, so swap time counts against the side that swapped in. Urgent work becoming ready on a GPU that patient work occupies with another model holds the patient attempts at once and demands the urgent model; when patient work has waited its max, the reverse, until the patient work drains or the urgent work reaches its own max. Same-model work runs side by side with the patient work throttled: urgent takes slots first, and patient concurrency on that model is capped at `max_parallel` minus the urgent attempts running, minus one for the free slot; patient work the cap keeps from starting is waiting. Only fleet work counts: fleetd never attributes router load it did not launch.
- **Within one class**, the model with the most ready work (then priority) is demanded next, and fleetd switches when the demanded model has no in-flight or ready work or when another model's work has waited `policy.json`'s `swap_quantum`, whichever comes first (REVIEW Item 14, scoped by HOUSEHOLD R2).
- **Holds** stop an agent at a tool boundary with nothing in flight: within a turn the policy answer is simply withheld (ESA's yield; the wire hook's unanswered `hook_callback` for an Anthropic agent, whose declared timeout is 24.85 days); between turns the next turn is withheld. Each held worker makes at most one more request, the one in flight, so the other side waits a bounded, structural amount and no grace timer is needed. Hold time is excluded from active time. A task cancelled while held gets a deny with a stop reason. Holding at the pre-tool check freezes the worker fully; holding after the tool instead is a per-tool refinement for later.
- **Messages follow from the max waits** (HOUSEHOLD R4): every hold is bounded (one in-flight request plus the target model's recorded load time), so each side gets a "by" time. To the person whose work is held: who has the GPU and when theirs resumes at the latest. To her when her work holds his: his work is being parked, hers begins in a moment. These are wakes (§4) and reach each person as issue chats; the copy is the chat's to phrase.
- **Swap log** (TEMPLATES R10): fleetd records every swap (model left, model loaded, start and end wall time, the attempts held and waiting). The pane shows a running total and each pipeline's share of wall time spent on swaps; the log is kept to see whether the review ⇄ fix model split hurts. No routing change for now.
- **KV cache across swaps** is the router's, keyed on `X-Conversation-Id`, which ESA's proxy sends per session (X11), a new id per session, reported for fleetd's store. On a swap back fleetd prefers the most recently active conversations of that model and keeps concurrent attempts per model near the saved-slot count. Anthropic agents need no conversation id.
- **Per-model limits** from config: `max_parallel` active and `max_total` assigned (parked included). `max_parallel` defaults to `total_slots - 1`: with one request in flight per attempt nothing fleet-side queues at the router, and the spare slot is for the user's own requests (Item 33).
- **Paused**: `/fleet pause` holds every local attempt with its lease released and stops launches; `/fleet resume` clears it. `/fleet stop` is a pause followed by the stop sequence on every local worker, so a reboot loses nothing and `/fleet resume` starts replacements from the handoffs. Anthropic agents need no GPU and keep running.
- fleetd records observed load time and throughput per model as tie-breakers and for the "by" times.
- **Anthropic** is an endpoint per account (`api: anthropic`, `auth: oauth-token`, no `base_url`), limited by subscription rate windows rather than slots. fleetd reads `usage` from stream-json per message and records it per account, model and window, weighted per model. Usage is monitored, not newly limited (TEMPLATES R11: at least three Opus-class calls per card plus spec work; the user adjusts). Levers as usage nears a configured cap, in order: pacing (fleetd delays the `hook_callback` answer within a turn and the next stdin turn between turns, by `pacing_ms` scaled with usage, capped only by config); slower starts; steering to the type's `local_equivalent`; the hard cap (new starts queue, in-flight work finishes, the person is told). Two accounts never contend here (HOUSEHOLD R6).

## 6. Permissions and sandbox

Every tool call in the fleet is made by the engine the agent runs in. fleetd evaluates the policy once, for every call, and the engine enforces the verdict: the wire `PreToolUse` hook answered on an Anthropic agent's pipes; ESA's per-call policy hook for a local worker (`onToolCall(job, { tool, input }) → allow | { deny, reason }`, awaited by pi's extension at `tool_call` as it awaits a hold release, X1). No answer means the call waits, so a hold and a policy check are one mechanism on both backends. Nothing is proxied and nothing in the fleet blocks on a human: an agent that needs one parks between turns.

Wire-hook facts (SPIKE.md §6, 2.1.296): a wire hook registered over stdin declares a `timeout` in seconds the engine honours, the largest safe literal being `2147483` (24.85 days); omitted or zero means 600 s; a miss fails closed as one denied call. A wire `allow` overrides a `dontAsk` deny, so no dialog opens; a hook deny reaches the model as a tool error. `--bare` disables every hook. A plugin hook has a 10 s budget, which now matters only in the client.

- **Policy per agent type**, evaluated in fleetd for both backends: `allow` for file tools whose resolved real path is inside the task's worktree and for Bash matching the type's command-prefix allowlist; `deny` for out-of-policy, including file-tool writes to `.git` and to any `.gitignore`; `needs-human` for the grey zone. The sandbox already confines paths, so the path check is a second line and a clearer error. No agent has `Agent`, `SendMessage`, `AskUserQuestion` or `ExitPlanMode` in its tools. The error streak (§4) is counted from the same stream the policy sees. Citations on `fleet_*` calls are validated here (§4a).
- **Grey zone** (read-only types never ask). For what policy marks needs-human, fleetd creates the ask and the deny reason tells the worker to end its turn with `fleet_handoff { outcome: awaiting-approval }`; the task parks in `needs-approval`, and approval resumes the worker with a message (ESA's reply to the job, X8; the next stdin turn for an Anthropic worker). On approval fleetd records `{ task, tool, normalised input, expires }` and allows one matching call; the resume message quotes the approved call and tells the worker to retry it verbatim. A retry that does not match goes through policy again. Denial is delivered the same way. There is no timeout: a parked worker holds no lease (ESA's `lease_grace_s`) and costs nothing; the aged-approval wake keeps the person informed.
- **Approval scope.** Whoever approves picks it: once, task (the command prefix for the rest of the task) or type (the prefix joins the type's allowlist as a grant in fleetd's store until `/fleet revoke`).
- **Replacement, not resume.** A parked worker always has a handoff, so a park is a handoff plus a live process. A parked worker whose process is gone (fleetd restart, crash) is not resumed: fleetd starts a replacement from the handoff (X10 for a local worker) whose first turn carries the task, the handoff and the approval or answer already recorded. No attempt is consumed. `claude -p --resume` is not used anywhere.
- **Questions.** `fleet_ask` (ESA's `ask_parent` for a local worker) returns text telling the worker to end its turn with `fleet_handoff { outcome: awaiting-input }`; fleetd records the question, the task parks in `needs-input`, and the answer resumes the worker by message. ESA's question timeout and cap are fleetd's config: the timeout effectively unbounded, the cap per type.
- **Local sandbox** is ESA's: pi in bubblewrap with the per-job proxy as its only network route, whose path allowlist also keeps workers off `/router/*` and `/models/*`. fleetd supplies, per job and never from a repo's `.esa/config.json` (X5, X7): the pipeline worktree as cwd, read-write, with `commit: false`; the repo's git dir read-only; the type's `home_binds` (toolchain dirs, read-only unless marked writable) into the tmpfs home; the task's artifact dir writable; the exchange dir read-only; `network` for a type that declares it. A command-prefix allowlist cannot confine a worker that can write files (a test runner runs whatever it wrote), which is why the whole process is sandboxed.
- **Anthropic sandbox** (PIVOT R4): the same mounts built by fleetd's own bubblewrap line (worktree as cwd, read-only for a read-only type; git dir read-only; the `claude` binary, Node and the pinned mod read-only; tmpfs home; the per-session `CLAUDE_CONFIG_DIR` and the artifact dir writable; the exchange dir read-only; private `/tmp` and `/run`, so no `cc-socks` socket exists for a delivery to reach or a send to leave), with network left shared so the engine reaches the API and no forwarder. The `script:test` and `script:integrate` test runs use the same line over the worktree in question with no agent inside; bootstrap adds network and the writable caches.
- **Bash policy**, on top of the sandbox: the type's command-prefix allowlist, matched per segment of a compound command (`cd` is allowed, Item 25); `git config`, `git commit`, `git update-ref`, `git branch -f|-D`, `git push` and `git remote` denied with a reason saying fleetd commits (the read-only mount is the real control). Paths in a Bash command are not checked. A global `diagnostics` prefix set (`rocm-smi`, `nvidia-smi`, `df`, `free`, `ps`, `uptime`) is available to types that declare it; it needs the device nodes bound in.
- **Read-only types** (judges, Fable, fact-gatherer, spec and card writers, Haiku) get Read, Grep, Glob with path checks and no Bash. Git comes from the mod (PIVOT R2): `fleet_git_log`, `fleet_git_diff`, `fleet_git_show` and `fleet_git_status`, registered by the agent-role mod in the process and run by it with `$.process.run(["git", …])` under the `GIT_DIR` and `GIT_WORK_TREE` fleetd put in the environment, restricted to those four operations, paths confined to the worktree, output bounded. The wire hook sees each call. The diagnostics set, if declared, is the one Bash a read-only type may have.
- **MCP.** A server's command, args and the binds it needs live in `mcp/<server>.json`; a type lists `server:tool` names (Item 20). An Anthropic type's servers go in `--mcp-config <file> --strict-mcp-config`, written by fleetd per type, and the wire hook checks their tools against the type's allowlist. MCP servers for local types wait until a type needs one (X7).
- **Skills.** The type's skill markdown goes into the Anthropic agent's `--system-prompt-file`, or ESA's `system_append` for a local job.
- **Who answers.** A permission ask is answered only by a human: the pane, `/fleet approve|deny`, or an issue chat, where the mod records the person's own plain-language answer to a question it raised, never the model's judgement (PIVOT-17 P6; the mechanism over Remote Control is S7). A worker's question climbs the ladder; the user answers through an attached chat (`fleet_answer`, the pane, `/fleet answer`) or an issue chat. Neither kind times out. She is never shown a fleet term, an id or a policy name, and never a command (HOUSEHOLD R9).
- **The chat session** keeps the engine's own verdicts, tightened by the orchestrator-mode allowlist (§10). Nothing hides `fleet:*` agent types and nothing guards `session.send` any more: no fleet agent type exists for the Agent tool, and no agent has a socket to send to.

### Minimal context

- **Anthropic agents**: `--system-prompt-file` replaces the prompt whole, with the stable parts first (role, then the type's skill text) so one type shares a cached prefix; the isolation flags and the six `CLAUDE_CODE_DISABLE_*` variables of §11a strip CLAUDE.md, the environment block, git instructions, background tasks, bundled skills and installed plugins. The task, acceptance and citation manifest go in the first user turn. Tools are the type's few only. Claude compacts well and its tool descriptions are tuned for it, so the agent role has no `tool.describe` rewrite and no compaction deny (PIVOT R5, ESA §3).
- **Local workers**: ESA's job spec carries the type's tools and `system_append` (its skill text); the first turn carries the card, the fact sheet and the manifest. Context is ESA's concern from there (§7).

## 7. Context management

- **Local workers never compact.** ESA's extension cancels compaction, asks for the handoff at the threshold, and relays to a fresh session that starts from the task plus the handoff; a hard overflow gets a handoff built from the session file. The threshold (about 8k tokens of context remaining to start; the handoff turn's own thinking counts, and the reasoning models think in thousands of tokens) and the handoff word budget (about 1000 words) are ESA config or delegate arguments. A replacement continues the attempt, and its first turn carries the task and the handoff's citation manifest. Latest handoff only: the request asks the worker to carry forward what still matters, and earlier handoffs stay on the attempt record for audit (Item 34, §17).
- **Oversized tool results never enter the context.** In ESA's extension (X12): a result that would overflow the remaining context minus the handoff reserve is written to the task's artifact dir and the model receives a short stub naming the path and the line count and telling it to read the file in pieces; no handoff and no summary. The cap is a `policy.json` knob passed to ESA. With 50k-token local contexts this matters more than it did.
- **Anthropic agents** carry nothing between calls. A judge call gets the diff, tests, spec, review history and test report as citations (§4a) and ends with `fleet_verdict`, or `fleet_answer` or `fleet_escalate` for a question. The prior Haiku summarisation of oversized judge inputs goes with R15 (§17). `--max-turns` bounds every run.
- **Haiku calls** have no transcript: each is one tool-less `claude -p --max-turns 1` whose input fleetd assembles from the task store to `haiku.input_tokens` (default 8k), stable parts first, as the system prompt file plus one user turn; the text is the `result`. A digest gets the state changes since the last wake and the latest handoffs; a type choice gets the candidates and the task's spec. Summarisation is never a local worker task.
- **People.** A live attached chat gets one batched digest turn via `$.prompt.submit` per wake, in its person's terms; full artifacts stay in the store and `fleet_result` pulls detail. An issue chat gets fleetd's account of the issue as its first prompt and later news as messages (§11); one issue, one chat. Whether several open issues batch into one chat per person per interval is PIVOT-17 P7; until ruled, every wake opens or updates an issue chat, and a live attached chat gets the digest as well.
- **Chat compaction** is the one long-lived context. The client mod hooks `session.compact`, adds instructions to keep open task ids, pending asks and the project list, and re-injects a fresh fleet summary from fleetd after the compaction.
- **Handoffs a worker did not write** are built from what fleetd has: ESA's session file for a local worker, the stream-json transcript for an Anthropic worker (a later-phase type), so a worker that stopped, was killed or died with fleetd leaves a usable note.

## 8. Storage

- SQLite in fleetd (`node:sqlite`): accounts; tasks (template, node, function, parent pipeline, account); attempts (resolved endpoint, model and profile, account, ESA job id, sessions with engine session id and conversation id, snapshot refs, handoffs, nudges, policy violations, the type and template definitions in force); tool-call log (from ESA's event stream for local workers, from the transcript for Anthropic agents); asks, approval records and type grants; attachments (chat sessions and issue chats); artifacts index; citation manifests delivered; endpoint observations and the swap log; Anthropic usage per account, model and window; parcels and their attachments.
- Worktrees under `~/.cache/fleet/worktrees/<repo-id>/<root-task>` for cards and `.../spec-<id>` for specs, outside the main tree so git never sees them as untracked; artifacts, reports, exchange dirs and saved oversized results under `~/.cache/fleet/tasks/<task>/`; an Anthropic agent's `CLAUDE_CONFIG_DIR` under `~/.cache/fleet/agents/<task>/<attempt>/<session>/`; ESA's state and job dirs under `~/.cache/fleet/esa/` (ESA P4: one `Engine` in fleetd, apart from every other ESA caller; the router's leases arbitrate between them); parcels under `~/.cache/fleet/parcels/<id>/`; issue-chat logs under `~/.cache/fleet/chats/`. Attempt snapshots are refs under `refs/fleet/` in the repo. All removed on cleanup (§4), artifact dirs after `retention_days`.
- Pinned release copies of the mod and fleetd under `~/.local/share/fleet/<version>/`.
- Config in `~/.config/fleet/` (§12), with each account's `setup-token` token in `accounts/<name>.token`, mode 0600, re-read on change so rotation needs no restart (PIVOT P1 as proposed). Nothing secret is in the mod's `userConfig`. A remote endpoint's key, when that phase comes, reaches the engine through the environment like the token, never a command line or a settings file.
- The socket path is `userConfig` in the client mod, so a dev chat can point at a dev fleetd; the dev fleetd takes `--state-dir` so it never shares the production store. `$.store` holds the per-project orchestrator-mode choice; `$.state` holds pane state.

## 9. UI (client role)

- **Orchestrator mode** is opt-in per project (`/fleet on|off`, remembered in `$.store`): the allowlist guard, the `prompt.compose` section and the `tool.describe` rewrites (§10). For her account it is simply on wherever the fleet tools are: no commands, no ids, plain requests ("send this to Andrew", "has Andrew sent me anything?", "how's my thing going?"), the recipient implicit, attachments picked from what is in front of her (HOUSEHOLD R9).
- `AbovePrompt` band: `fleet [on]: 3 running · 2 queued · 1 ask · llama-router: Flash-Next busy · anthropic: ok`; an endpoint down shows its reason (a token to renew).
- `/fleet` pane: pipeline tree for the current project (template, node, state, type, model, attempt, age, stale marker, swap share); global header; hotkeys for detail, answer, approve/deny with scope, approve a spec's merge, steer, cancel, retry; the merge report view; parcels; per type the nudge rate, the ask rate and the task success rate; the Anthropic usage view per account.
- Task detail pane: spec or card, state history, last tool calls, handoff, artifacts, citations delivered.
- Toasts for escalations, new asks, stale pipelines and arriving parcels, at the terminal. `$.ui.status` for fleetd connection state. Away from the terminal the push and the issue chat are the surface (§2).
- Commands: `/fleet`, `/fleet on|off`, `/fleet status`, `/fleet answer <id> <text>`, `/fleet approve <ask> [once|task|type]`, `/fleet approve <spec>` (merge ahead of time), `/fleet deny <ask>`, `/fleet steer <pipeline> <notes>`, `/fleet grants`, `/fleet revoke <grant>`, `/fleet cancel <id>`, `/fleet retry <id>`, `/fleet gc`, `/fleet endpoints`, `/fleet pause|resume|stop`, `/fleet token set|status` (the account's token, written through fleetd), `/fleet parcels`. There is no `/fleet land`.

## 10. Mod tools

| Who | Tools | Where they run |
|---|---|---|
| chat and issue chats | `fleet_assign`, `fleet_status`, `fleet_result`, `fleet_answer`, `fleet_cancel`, `fleet_retry`; parcels: send, list, read, import; `fleet_unseen` (everything for this person not yet seen: wait messages, results, parcels) | client mod, over the socket |
| judges, Fable | Read, Grep, Glob; `fleet_git_log|diff|show|status` (run by the mod, §6); `fleet_verdict { decision: accept \| send-back \| spec-revision \| escalate, target?, notes, citations, spec?, acceptance?, carry_snapshot?, rollback_to? }` at a check; `fleet_answer` and `fleet_escalate` (to `fable` or `user`) for a question | stubs in the agent's own process, recorded from the wire hook; store facts arrive in the exchange dir |
| fact-gatherer, spec writer, card writer | Read, Grep, Glob, `fleet_git_*`; `fleet_handoff` carrying the produced artifact as citations (a fact-sheet tool is implementation's call) | same |
| local workers | `fleet_escalate { reason }`, `fleet_ask { question }`, `fleet_handoff { outcome, summary, next_steps?, review?, citations }` | `fleet_handoff` is ESA's result tool with fleetd's schema (X6); `fleet_ask` is `ask_parent`; `fleet_escalate` is an outcome or a result field, settled in X6 |

There is no approve, land or merge tool: those are the person's, through the pane, `/fleet` or an issue chat's question.

`fleet_assign { project?, account?, template | task, input, agent_type?, deps?, priority?, judge?, max_attempts?, active_ms?, rounds? }`: `project` defaults to the chat's cwd project, `account` to the chat's; `template` instantiates it with `input` (requirements for `spec`, a card for `software`); `task` creates one node. Returns the root task id.

`fleet_handoff { outcome: done | blocked | awaiting-approval | awaiting-input | gave-up, summary, next_steps?, review?: accept | changes, citations }` ends every worker turn and is the structured outcome the state machine reads, not the engine's `result`. `review` is required from a review node. A turn that ends without one gets the handoff request once; a second silent turn is `gave-up` with a handoff fleetd builds (Item 27). fleetd records every nudge and the pane shows the rate per type.

Parcels (HOUSEHOLD R7): a parcel has a sender, a recipient, a note, and attachments of four kinds: text, links (stored, never fetched), plain files, and git items (a bundle, or a repo and ref fleetd fetches on import). Caps in `policy.json`. It never reaches a model on its own: never in a digest beyond "a parcel arrived from <sender>", never in an agent's first turn; the recipient's chat reads it only when its person asks, and then as data. To build on one, the recipient imports it (a bundle into a `parcel/<id>` branch of a repo they name; files into the project) and cites it in a spec's requirements. That import is the human gate: work built from a parcel runs on the recipient's account and wait class. Each account carries a list of names for the chat to match the recipient; nothing fails on an unlisted name.

Chat-session allowlist, active in orchestrator mode: `fleet_*`, Read, Grep, Glob, WebSearch, WebFetch, SendMessage, ListAgents (PIVOT R1). Everything else, `esa-mcp`'s tools included, is denied with a reason that says to assign it. Denied tools cannot be hidden, so `tool.describe` rewrites their descriptions to say they are delegated here, and `prompt.compose` appends an orchestrator section: what the fleet is, how to assign, that it must not do the work itself.

## 11. Mod ⇄ fleetd protocol

Three channels. The first is pulled; the second and third are pipes and a library call. fleetd also starts issue chats and writes into them (PIVOT-17 R4), which amends the earlier rule that nothing is pushed.

1. **Socket, client ⇄ fleetd**: JSON over the Unix socket with `$.http.fetch({ socketPath })`; every call short. `attach { session_id, cwd, account, protocol, kind: chat | issue:<id> }` carries a protocol version, and fleetd refuses an incompatible client with a message the band shows. Calls: `attach`, `detach`, `create_task`, `cancel`, `retry`, `answer`, `approve { ask | spec, scope }`, `deny`, `steer`, `grants`, `revoke`, `gc`, `status`, `result`, `endpoints`, `pause`, `resume`, `stop`, `token`, `parcel_send|list|read|import`, `unseen`, `poll_wakes`. The chat mod calls `poll_wakes` from a `$.clock.every` poll, which is also its liveness signal; due digests come back and the mod posts them as one batched turn with `$.prompt.submit`. A project's digests go to the newest live chat attached in that project by that account, else the newest live chat of that account anywhere, and otherwise open an issue chat.
2. **Pipes, fleetd ⇄ Anthropic agent**: stream-json both ways. fleetd writes user turns (the first prompt; for a later-phase Anthropic worker, a resume after a park and the handoff request) to stdin, each with a `priority` (`now` cuts in at the next tool boundary; `next` otherwise; a message without one merges into the running turn and drops its remaining tool calls), and reads every assistant message, tool use, tool result, usage and the final `result` from stdout. On the same pipes fleetd is the control-protocol host: `initialize` with the `PreToolUse` registration (`timeout: 2147483`) as the first frame, a verdict for each `hook_callback` (delayed for a hold or pacing), the `fleet_*` stub inputs recorded from those callbacks, and `interrupt` when the stop sequence needs it. The process is the correlation.
3. **ESA engine API, fleetd ⇄ local worker**: `engine.delegate({ profile, task, tools, system_append, worktree, commit: false, ro_binds, rw_binds, network, lease, result_schema, handoff? })` (X4–X7, X10), the policy hook (X1), the call, result and request events (X2), `hold`/`release` (X3), the reply to a question (X8), `stop` with a handoff (X9). ESA's snapshot carries the job state, the session's conversation id (X11) and the result.
4. **Issue chats**: fleetd launches the session (§11a) with the issue as its first prompt. Later news for the same issue is delivered either through the client mod's `poll_wakes` and `$.prompt.submit`, or by writing one line, `{"type":"user","message":{"role":"user","content":"…"}}`, to the session's peer socket (`messagingSocketPath` in `sessions/<pid>.json`; verified, PIVOT-17 §2.5), which the engine queues at `priority=next` and the session sees as another session's message. Which is the normal path and which the fallback is P3 (§17). Every message fleetd writes carries the `fleetd:` prefix the standing instruction names.

Messaging within the fleet is mod-provided: no agent has SendMessage or a socket, workers get `fleet_*` stubs, and every message is a fleetd record. The chat may use SendMessage for its own purposes outside fleetd.

## 11a. How things get launched

| What | Launched by | Mechanism | Lifetime |
|---|---|---|---|
| fleetd | systemd user unit (`fleetd.service`), or the client mod on `session.start` when the socket is dead: `$.process.run(["setsid", "node", "fleetd.js", "--daemon"])`, the child detaching at once | takes an exclusive `flock` on `~/.cache/fleet/fleetd.lock` before listening, so two chats starting it get one daemon; `--daemon` redirects its stdio to its log | until stopped |
| Anthropic agent | fleetd | a `claude -p` child inside fleetd's bubblewrap line, the Anthropic variant below, cwd the worktree, one process per call or judgement; a Haiku call is the same line with no tools and `--max-turns 1` | one call or one judgement |
| local worker | fleetd | ESA `delegate`, see ESA's design; a replacement from the handoff (X10) at the context threshold, after a park whose process is gone, and for every attempt running or parked when fleetd last stopped | one attempt, possibly several sessions |
| issue chat | fleetd | an interactive `claude --remote-control "<title>"` in a PTY (util-linux `script -qf -c <launcher> <log>`, stdin a FIFO held open), under `env -i` with only home, path, locale, `TERM` and runtime-dir variables, the person's login `CLAUDE_CONFIG_DIR`, cwd a git root that person has already trusted (the project, or the account's neutral folder for issues with no project); the first prompt as the positional argument, the standing instruction in `--append-system-prompt`, arguments read from files by a launcher script; `SIGTERM` to close, which archives the claude.ai session (PIVOT-17 P1 as recommended) | the issue's, or an idle limit |
| integrate, land, merge, bootstrap, test and build scripts | fleetd; merge only on approval | fleetd child process, output to a report file; tests inside the sandbox, bootstrap inside the sandbox with network | one run |

Anthropic launch line (inside fleetd's bubblewrap line, cwd `<worktree>`):

```
CLAUDE_CODE_OAUTH_TOKEN=<from ~/.config/fleet/accounts/<account>.token> \
CLAUDE_CONFIG_DIR=~/.cache/fleet/agents/<task>/<attempt>/<session> \
GIT_DIR=<git dir from fleetd's records> GIT_WORK_TREE=<worktree> \
CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 CLAUDE_CODE_DISABLE_BUNDLED_SKILLS=1 \
CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 CLAUDE_CODE_DISABLE_CLAUDE_MDS=1 \
CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS=1 CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1 \
claude -p \
  --setting-sources "" \
  --model <opus | fable | haiku> \
  --system-prompt-file <built by fleetd from the type> \
  --tools <Read,Grep,Glob for a read-only type; none for Haiku> --permission-mode dontAsk --max-turns <budget> \
  --plugin-dir ~/.local/share/fleet/<version>/mod \
  --mcp-config <type's servers, if any> --strict-mcp-config \
  --settings '{ "attribution": false, "totalTokensReminder": "off",
                "pluginConfigs": { "fleet": { "options": { "role": "agent", "task": "<task>", "attempt": <n>, "git": true } } } }' \
  --input-format stream-json --output-format stream-json --include-partial-messages --verbose
```

fleetd builds this environment from scratch, never from its own, so a key in fleetd's environment or the systemd unit cannot shadow the token (`ANTHROPIC_API_KEY` overrides `CLAUDE_CODE_OAUTH_TOKEN`); the token goes in the environment handed to the `exec` inside bubblewrap, never on a command line. `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY` and `ANTHROPIC_CUSTOM_HEADERS` are unset. `GIT_DIR` and `GIT_WORK_TREE` only for a type with the git tools. `--bare` is not used: it kills the wire hook and forces API-key auth. The token must appear nowhere in stream-json, the transcript under the config dir, or fleetd's logs (S1). fleetd holding a token it hands to engine processes is the same trust as `~/.claude/.credentials.json`, which anything running as the user can read; "the credential never leaves the engine" was about not building a proxy, and fleetd still makes no model request. `/proc/self/environ` inside the sandbox is readable only by the engine for a read-only type; a Bash-bearing Anthropic type is a later phase and P4 applies to it.

Issue-chat launch line (from a launcher script that reads its arguments from files):

```
env -i HOME=… PATH=… LANG=… TERM=… XDG_RUNTIME_DIR=… CLAUDE_CONFIG_DIR=<account's login dir> \
script -qf -c 'claude --remote-control "<plain title>" --model <per account> --permission-mode default \
  --plugin-dir ~/.local/share/fleet/<version>/mod \
  --append-system-prompt "<standing instruction>" "<fleetd's account of the issue, prefixed fleetd:>"' <log>
```

The standing instruction says that messages prefixed `fleetd:` come on the person's instruction, are information and never permission, are to be explained in plain words and followed by a PushNotification, and that the tool's "Not sent" refers only to the terminal (PIVOT-17 §2.10). `-p` silently ignores `--remote-control`, so issue chats are interactive sessions. The inherited-environment trap is real: a session launched with this desktop session's variables registers no `sessions/<pid>.json` and cannot be reached.

## 12. Config (`~/.config/fleet/`)

- `accounts/<name>.json`: `{ names[], wait_class: patient | urgent, config_dir, token_file, neutral_cwd, model?, issue_chats { max_open, idle_s } }` and `accounts/<name>.token` (0600). Asks needing engineering judgement route to the account marked `engineer` (HOUSEHOLD R11).
- `endpoints.json`: `{ name, api: anthropic, auth: none | oauth-token, account?, base_url?, discovery, models: [{ id, max_parallel?, max_total, speed_class, quality_class, roles[], quirks{}, token_weight?, local_equivalent?, vision { min_px }? }] }`. The Anthropic entry is one per account, with `rate`, `budget { windows }`, `pacing { base_ms, max_ms }` and per-model `token_weight`. The local entry keeps only what ESA does not know (capacity hints, speed and quality classes, steering), keyed by the profile's model; llama-router's residency and slot counts come from its routes. `max_parallel` defaults to `total_slots - 1`.
- ESA's own config, `~/.config/external-subagents/config.json`, holds the router URL and the profiles; fleetd builds its engine from it plus fleetd's overrides and a state dir under `~/.cache/fleet/esa/` (ESA P3, P4). How the profile list is managed is open; the user may maintain it by hand.
- `agents/<type>.json`: `{ name, endpoint, model | profile, system_prompt_file, tools[], bash_prefixes[], diagnostics?, network?, home_binds?: [{ path, writable? }], mcp: ["server:tool"], skills[], effort?, active_ms?, scope: project | global, local_equivalent?, git?: true }`. `profile` for a local type, `model` for an Anthropic one; `network` is implied by an Anthropic endpoint. fleetd watches the directory.
- `templates/<name>.json` (§4), watched like `agents/`. `skills/<name>.md`. `mcp/<server>.json` with its binds. `images/<name>.json` profiles come with the image template (later phase).
- `loops.json`: detection thresholds. `merge.json`: per repo, the test command, `unit_test` (integrate's command), the `bootstrap` command and its writable cache paths, the target branch, `land: pr | build`, the build command, the remote and the CI check names, `approval: standing | report`.
- `policy.json`: the aged-approval wake threshold; attachment expiry in missed poll intervals; the handoff threshold and word budget and the oversized-result cap (passed to ESA); the stop deadline; the task defaults (`max_attempts` 2, `rounds { test: 3, review: 3, qa: 2 }`, `active_ms` 45 min, `priority`); `retention_days` and `stale_days`; `haiku.input_tokens`; `citation_header_words` (40); `swap_quantum`; the wait classes' max waits (`urgent` 5 min, `patient` 30 min); parcel size caps; issue-chat defaults (idle limit, open chats per person). There are no ask timeouts.

## 12a. Repo layout and testing

```
cc-orchestrator-mod/
  DESIGN.md
  mod/                 the Claude Code mod, roles client and agent
    .claude-plugin/plugin.json   userConfig: role, fleetd socket (client), task, attempt and git (agent)
    hooks/hooks.json, hooks/register.ts, hooks/*.ts
    types/index.d.ts   $.state contract (ours; */.claude-plugin/types/ is the engine's, laid on each load, never edited)
    *.test.ts          claude plugin test mod/
  fleetd/              Node 22 daemon; depends on external-subagents (a local path or the deployed release)
    src/               template engine and routing, state machine, policy evaluator, store, Anthropic launcher and control-protocol host, ESA integration, issue-chat launcher, socket, scheduler, git acts
    test/
  config.example/      accounts/, endpoints.json, agents/, templates/, skills/, mcp/, loops.json, merge.json, policy.json
  systemd/fleetd.service
```

`mod-warden/` is gone with the hub. The mod is developed from the repo with `--plugin-dir mod/` on a dev chat against a dev fleetd (`--state-dir`, its own socket), so edits hot-reload; production loads the pinned release copy. Validate with `claude plugin validate mod/`; type-check with `tsc -p mod/` once the engine has laid its types.

- Mod behaviour: `claude plugin test` for the allowlist guard and `/fleet on|off`, the stubs, the `fleet_git_*` tools, attach and re-attach on `/clear`, the compaction hook, the parcel tools, the pane under `terminal` and `desktop`.
- fleetd: Node's test runner against an in-memory SQLite; ESA's `test/fake-router.ts` or a fake engine for local work; a fake `claude` that speaks stream-json and the control protocol on its pipes for Anthropic agents (no base URL, token in the environment); the template engine (functions, spawn and join, rounds, artifacts, user and external checks), the state machine, routing, the ladder, wait classes, the policy evaluator, git acts with recovery, loop detection, the issue-chat launcher against a fake PTY.
- End to end: the §15 spikes, then one spec with two cards through the stack on a scratch repo.

## 12b. Later phases

- **Writable Anthropic worker types** (PIVOT P2): the Anthropic launch variant with Bash and a read-write worktree, parking by a withheld stdin turn like any worker; the mod's agent role would then need the compaction and result-cap hooks it dropped, and P4 (`/proc/self/environ`) must be settled.
- **Non-software templates**: book review first (text only), then book, audiobook and image once llama-router hosts TTS, ASR and diffusion as tenants (R21) and the image profiles and `vision.min_px` exist (R24). A platform profile for audiobooks (R22).
- **More endpoints** through ESA: cloud OpenAI-compatible APIs, budgeted paid APIs, free-model lists; keys through the environment; the rate, budget and pacing levers extend to them.
- **An MCP front** over public HTTPS with OAuth (HOUSEHOLD R8) for claude.ai and the Windows desktop app, with the "what have I not seen" tool and the upload path (HOUSEHOLD P9), only if issue chats and P2 below leave a gap (PIVOT-17 P5).
- **Starting new work away from a terminal** (PIVOT-17 P2): a standing home session per person, a `claude remote-control` daemon per person (the server picks its sessions' model and prompt), or both.
- **Several accounts beyond the household**: who holds whose token, per-account usage and authority, shared repos (PIVOT §11), now as a question about issue chats rather than a bot.
- `claude -p --resume` for a parked Anthropic worker if re-prefilling from a handoff loses too much; benchmarking tasks that refresh `speed_class` and `quality_class`; a decision model as a rung on the permissions ladder, with its threshold, audit record and scopes designed first.

## 13. Facts that shaped this

Load-bearing and verified; re-checked at the start of the step that depends on them. Engine 2.1.296 unless noted; issue-chat facts on 2.1.302.

- `claude -p` can be hosted over its pipes: a wire hook registered at `initialize` is answered after a wait bounded only by its declared `timeout` (up to `2147483` s); a wire `allow` overrides `dontAsk`; a miss fails closed; `--bare` disables wire and plugin hooks alike (SPIKE.md §6).
- `-p` starts in an untrusted cwd with no dialog; with an empty `CLAUDE_CONFIG_DIR`, `--setting-sources ""` and `--strict-mcp-config` only the `--plugin-dir` plugins and the built-ins load and only the `--tools` list is offered (SPIKE.md §6 cell G, PIVOT §2). The SDK retries an unreachable API 10 times from 530 ms.
- `claude setup-token` gives a one-year subscription token for `CLAUDE_CODE_OAUTH_TOKEN`; `ANTHROPIC_API_KEY` overrides it.
- Stdin user turns during a turn queue to the next tool boundary and need a `priority`; `interrupt` ends a turn mid-generation and the session survives; there is no per-tool abort (host-repo measurements, to re-check).
- bubblewrap 0.11.1 works under this distribution's AppArmor; a read-only git dir leaves `status`, `diff` and `log` working and `update-ref` failing (SPIKE.md §5).
- A plugin hook has a 10 s budget and `$.http.fetch` 30 s, non-streaming; `$.process.spawn` children die on hot reload; `$.store` is 4 MiB and `$.fs` 4 MiB per file; tools cannot be hidden, only denied and re-described; a `-p` process cannot outlive its host.
- ESA's smoke run (2026-10-16, Qwen3.8-27B) passed a research job and a code job sandboxed, pi on `openai-completions`.
- Remote Control (PIVOT-17 §2, RC-SPIKE): the `claude remote-control` daemon has no local socket or port and takes its work from a server-side queue, so it cannot be driven from outside; interactive `claude --remote-control <name>` under a PTY starts cleanly with no consent dialog, is listed on claude.ai, and honours `--model`; the launch environment must be built from scratch; PushNotification's "Not sent" covers only the terminal and the push still reaches the phone and claude.ai, reliably with a standing instruction; a same-user process can write a user message to the session's peer socket with no auth line; SIGTERM archives the session cleanly; each git root needs its own trust; typing into the TUI over a raw PTY does not submit; `-p` ignores `--remote-control`.
- History, no longer load-bearing: the `--bg` hub facts (SPIKE.md §1, §2) and the local `claude -p` worker line and its 63-token measurement (SPIKE.md §6 G2 and the follow-up).

## 14. Spikes

Done: 2026-10-09 (hub, permissions, fleetd loop, client; SPIKE.md), 2026-10-10 (wire hooks, `--bare`, timeouts; SPIKE.md §6), 2026-10-11 (`-p` in an untrusted cwd), 2026-10-16 (ESA smoke run), 2026-10-17 (Remote Control; PIVOT-2026-10-17.md §2, RC-SPIKE-2026-10-17.md). The spike code in `mod/`, `mod-warden/` and `fleetd/` is the starting point; the warden and the worker role are dropped.

## 15. Open questions

Anthropic agents (start of §16 step 3; PIVOT §9):

- S1: a `setup-token` token in `-p` with the isolation flags; `apiKeySource`; the token nowhere in stream-json, the transcript or stderr.
- S2: `opus`, `fable`, `haiku` reachable under subscription limits; what a rate-limit looks like in stream-json.
- S3: concurrent `-p` processes on one token are independent.
- S4: inside bubblewrap with shared network: the API reachable, the environment only fleetd's, no `cc-socks` socket with a private `/run`.
- S5: a tool-less call: whether `--tools ""` is accepted (else `--tools Read` with every call denied), `--max-turns 1`, and the one-shot Haiku cold-start cost.
- S6: `fleet_git_*` with `$.process.run` in the sandbox against the read-only git dir; the wire hook seeing mod-registered stub calls with their input.
- S7: stream-json usage fields suffice for the windows; the SDK retry profile for the outage rule.
- S8: the variable that drops the Claude Code marker, if it still matters.
- PIVOT P4: `/proc/self/environ` for a Bash-bearing Anthropic type (later phase).

Local workers: X1–X12 as they land in ESA; the router's lease implementation (ESA advisory until then); how ESA's profile list is managed (ESA P3); image input to local models through llama-server's Anthropic route with a vision preset, checked when one is next resident (TEMPLATES R21).

Issue chats (PIVOT-17): S1 her login under a second config dir on the same Unix user (her pushes, not listed among his sessions); S2 the Windows desktop app listing Remote Control sessions and showing pushes; S5 long life (bridge token refresh, fleetd or host restart, `--resume <id> --remote-control`); S6 an attachment sent from the app reaching the session as a file for a parcel; S7 a tool ask shown and answerable over Remote Control; S8 whether the model stops reporting "Not sent"; S9 the standing instruction on the chosen model, and that an unprefixed message still gets the peer caution. Rulings pending: P2 (new work away from a terminal), P3 (delivery path), P4 (lifecycle, caps, reopen or new), P5 (what of HOUSEHOLD R8 survives), P6 (approvals in chat), P7 (batching).

Client: `$.prompt.submit` while a turn is running or a prompt is typed but unsent. If the MCP front is built: HOUSEHOLD P9's upload spike (claude.ai's code-execution sandbox reaching the Cloudflare host, else a GitHub connector that can push), and whether claude.ai has added elicitation for custom connectors.

Router side: the `/status` shape; the allocation behind `/router` (read as residency only); KV-cache save and restore keyed on `X-Conversation-Id`; the lease implementation.

## 16. Implementation order

Each step ends with something runnable and tested before the next starts.

1. **fleetd core**: config loading (accounts, endpoints, agents, templates, skills, mcp, loops, merge, policy), SQLite schema, the template engine (functions, spawn and join, artifacts, rounds, user and external checks), the state machine with parked-state resumes, routing and the ladder, wait classes and the scheduler's own ordering, the policy evaluator (per-type allow, deny, needs-human; Bash policy; approval matching; the streak; citation validation), the client socket group with protocol version, attachment liveness and the daemon lock, parcels. Fake tests.
2. **Backends and git**: X1–X7 in ESA with its own tests, then fleetd's use of them and X8–X12 as needed; the Anthropic launch variant with the bubblewrap line, the control-protocol host, the stream-json reader, usage and pacing by delay, the token files; gate commits and snapshots with the `.gitignore` check; the integrate, land, merge, bootstrap and cleanup acts with recovery; loop detection and active time; leases and holds, pause and stop; the `software`, `spec` and `qa` templates. Ends with one card through facts → tests ⇄ judge-tests, the judge stubbed by a fixed verdict.
3. **Anthropic agents**: the S1–S8 spike, then the judge, Fable, Haiku, fact-gatherer, spec-writer and card-writer types end to end with a real verdict replacing step 2's.
4. **Mod, client role**: `/fleet on|off` with the per-project memory, the allowlist guard, `prompt.compose` and `tool.describe`, the `fleet_*` tools with the `fleet_assign` schema and the parcel tools, attach with cwd mapped through the common git dir, detach and re-attach, the compaction hook, wake polling and digests.
5. **Issue chats**: the launcher and standing instruction, delivery (P3), lifecycle (P4), approvals in chat (P6); the S1, S2, S5–S9 spikes; her account end to end.
6. **UI**: band, pane and task detail (swap share, nudge and ask rates, usage, merge report, parcels), commands, toasts.
7. **Launchers**: the systemd unit with `KillMode` left default so every agent dies with fleetd, the in-mod fallback from the pinned install, release copies, `fleet token set` and the token-expiry path, `config.example/`.
8. **End to end**: one spec with two cards on a scratch repo, then the first real task; then book review as the first non-software template.

## 17. Merge notes (for the cross-review)

What each source contributed, and the calls this document made where sources met without a ruling.

- **Superseded and dropped**: the hub session, the warden plugin, `$.agent.spawn`/`$.model.complete`, leases and acks for hub events, the registration wait, `register_spawn`/`register_agent`, the hub's `--max-turns` item, the SendMessage guard and `agent.offer` hiding (PIVOT). The local `claude -p` worker: its launch line, the worker role's `tool.describe`, compaction deny and result-cap hooks, the forwarder and the router's Unix socket, the per-type hook switches (ESA). The per-repo integration branch, `/fleet land`, "phase pipeline" and judge-phase (TEMPLATES). The cloud messaging-platform client and HOUSEHOLD R10 (PIVOT-17). The REVIEW items absorbed by those pivots: 6, 8, 18, 21, 23, 30, 31, 32.
- **REVIEW items applied** beyond those already folded into DESIGN.md (4, 5, 13, 16, 22, 24–27): 1 (stale skips parked and user-check pipelines), 2 (overrun is a replacement, the trigger line gone), 3 (two trigger lists), 7, 9 (through the generic check rule), 10 (no rebase task: fleetd merges in and a fix follows; now R18 and R12), 11 and 12 (verdict fields), 14 (quantum within a class), 15 (outages, with the authentication case), 17 (completion wakes), 19, 20, 28, 29, 33, 34.
- **Calls made here**: (a) the `blocked` state is renamed `dep-failed` and the outcome keeps `blocked`, because ESA X6 is the later source and fixes the outcome set. (b) A revised spec resets the card's rounds (Item 11 asked which). (c) Latest handoff only, earlier ones kept on the attempt record (Item 34). (d) Haiku summarisation of oversized judge inputs is dropped under R15; judges receive citations. (e) PIVOT P1 (token file and `/fleet token`) and P3 (read-only worktree for read-only types) adopted as proposed; P5 moot per ESA. (f) PIVOT-17 P1 adopted as recommended; P3 left open with both paths described; until P7 is ruled every wake opens or updates an issue chat and a live chat also gets the digest. (g) `accounts/<name>.json` as the home for the per-person config HOUSEHOLD and PIVOT-17 each asked for; an `engineer` marker for R11. (h) Tool and call names for parcels and `fleet_unseen` are proposed, not ruled. (i) Haiku's type-choice validation moved from the hub to fleetd. (j) The QA runner is a local agent type as TEMPLATES describes; where it runs and how the build artifact reaches it is left to implementation.
- **Not merged**: CLAUDE.md and SPIKE.md edits; the sidecars themselves. CLAUDE.md's first paragraph, `mod-warden/` line, hub lines and testing line need the same changes once this document replaces DESIGN.md.
