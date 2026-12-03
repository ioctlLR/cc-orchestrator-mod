# cc-orchestrator-mod (the fleet)

A Claude Code mod plus a local daemon, `fleetd`, that turn an interactive Claude Code session into a
delegating orchestrator over a fleet of agents. Some agents run on Anthropic models; others run on
local models served from one GPU. Work runs as **templates**: named pipelines defined as data. The
software template runs spec → cards → implementation → QA → merge, with judge agents, retries,
escalation and human approval at the merge.

I built it by directing AI agents (Claude Code) through a written design record, step
plans and independent reviews. Nearly every commit is agent-authored. The design decisions and the
rulings on open questions are mine, and they are recorded in the docs listed below.

**Status:** in daily use on one Ubuntu workstation, by a household of two people (one technical, one
not). It is built for that setup, not packaged for anyone else's. Expect hard-coded assumptions,
setup steps that only exist in the docs, and features that are designed but not built
(`DESIGN.md` §15 lists them).

## How it fits together

```
 terminal chat sessions                    fleetd (Node 22 daemon, one per household)
 ┌──────────────────────┐      socket      ┌─────────────────────────────────────┐
 │ fleet mod (client)   │◄────────────────►│ scheduler, templates, routing rules │
 │  allowlist guard     │                  │ task store (SQLite)                 │
 │  fleet_* tools       │                  │ policy evaluator                    │
 │  pane, band, toasts  │                  │ asks, parcels, issues               │
 └──────────────────────┘                  │ endpoint monitors, usage windows    │
 Cloudflare Worker: connector,  outbound   │ Anthropic launcher, token files     │
  web app (inbox), Web Push  ◄─WebSocket───│ uplink client                       │
  claude.ai chats and phones   (uplink)    │ ESA engine (in process)             │
  reach it, never the LAN                  │ gate commits, snapshots, integrate, │
                                           │  land, merge, bootstrap, cleanup    │
                                           │ sandbox (bwrap) for agents, scripts │
                                           └─┬─────────────────┬─────────────────┘
   stdin/stdout stream-json                  │                 │ delegate, hold, release, stop,
   + wire PreToolUse hook                    │                 │ reply; policy hook; events
                                             ▼                 ▼
 Anthropic agents: one `claude -p` per call,        local workers: one ESA job per attempt,
 judgement or attempt, in bwrap: judges,            pi in bwrap, cwd the pipeline's worktree;
 Fable, Haiku, fact-gatherer, spec and card         its model proxy is its only route out
 writers; the API only via fleetd's proxy,            │ router lease
 on the pipeline account's token                      ▼
                                                    llama-router (model router on localhost)
```

- **The chat session delegates; it does not do the work.** A tool allowlist on the chat session
  enforces that.
- **Routing is code, not a model.** fleetd instantiates templates, routes each node by its function,
  retries and escalates by rule. A small model is called only for text that needs no judgement
  (digests, for example).
- **The sandbox is the control.** Every agent runs in bubblewrap with no access to people's files,
  credentials, network, git refs or fleetd itself. Permission asks are left for what reaches past the
  sandbox, and only a person can answer one.
- **One policy, one audit trail.** fleetd evaluates the policy for every tool call in the fleet,
  whichever engine made it.
- **Workers never move a git ref.** fleetd commits at the judge gates, and only a merge a person
  approved touches the target branch.
- **People get digests and inbox items, never raw transcripts.** A Cloudflare Worker serves an
  installable web app (inbox, approvals, Web Push) and a claude.ai custom connector. fleetd reaches the
  Worker by dialling out, so the LAN takes no inbound connections.
- **Two people, one fleet.** GPU scheduling is by how much each person minds waiting, not by usage.
  The non-technical person's side needs nothing fleet-specific: plain-language requests, and plain
  yes/no questions about their own work only.

## Repository layout

| Path | What |
|---|---|
| `mod/` | The Claude Code mod: terminal client (`fleet_*` tools, `/fleet` commands, pane and band) and the agent-side role for agents fleetd launches |
| `fleetd/` | The daemon: socket server, SQLite task store, scheduler, templates, policy evaluator, Anthropic launcher, ESA integration, git gates |
| `worker/` | The Cloudflare Worker: claude.ai connector (MCP over OAuth), web app and inbox, Web Push, the uplink Durable Object, watchdog endpoints |
| `watchdog/` | Host watchdog that reports silence and failures to the Worker |
| `systemd/` | The `fleetd` service unit (runs as a dedicated `fleet` user) |
| `config.example/` | Example accounts, agent types, prompts, skills and templates (`spec`, `software`, `qa`, `build`, `deploy`) |
| `test/` | Cross-package tests (mod library schemas, integration) |

## Documents

The design and build history are in the repo on purpose; they show how the system was specified and
built.

- `DESIGN.md`: the settled design. Every decision is here, with its date; §15 is the open list.
- `SPIKE.md`, `RC-SPIKE-2026-10-17.md`: what was measured against the real Claude Code engine before
  the design relied on it.
- `BUILD-PLAN.md`, `STEP-*-PLAN.md`: build order and per-step plans.
- `BUILD-STATUS.md`: running build log (what was built, reviewed, deployed, and what waits on a ruling).

## Requirements

- Linux with bubblewrap, Node 22, git
- Claude Code with mods support
- external-subagents (a sibling repo) for local-model workers, and a llama.cpp model router
  that implements its lease API
- A Cloudflare account (Workers, Durable Objects, KV) for the connector, web app and push
- A Google OAuth client for sign-in to the web app and connector

## Development

```bash
npm install                    # root workspace; vendors external-subagents
cd fleetd && npm test          # unit tests (Node's test runner, in-memory SQLite, fake claude and router)
npm run check                  # type-check
cd .. && claude plugin test mod
cd worker && npm install --no-workspaces && npm test
```

## Related

- **external-subagents**: runs local-model workers as sandboxed pi sessions with GPU leases and
  context relays. fleetd embeds it as a library.
- **[llama-server-router](https://github.com/ioctlLR/llama-server-router)** (fork): the model router that swaps models on the GPU and grants the leases.

## License

MIT. See [LICENSE](LICENSE).
