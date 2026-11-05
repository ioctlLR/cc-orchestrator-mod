# cc-orchestrator-mod

A Claude Code mod plus a local daemon that run an agent fleet for a household of two accounts. The chat session delegates. `fleetd` runs work as templates (software: spec → cards → QA → merge), routes by rule and evaluates every tool-call policy. It launches the Anthropic agents (judges, Fable, Haiku, the producer types) as sandboxed `claude -p` processes on the requesting account's token, runs local-model workers as jobs of the `external-subagents` library (`../external-subagents`, `external-subagents/core`: pi in bwrap, router leases, relays), extended there for what fleetd needs, and reaches people at the terminal and, under D-P8 (approved 2026-11-04, folded into `DESIGN.md` §9–§11 on 2026-11-05), through a web-app inbox with Web Push and a claude.ai connector, which replace the earlier issue chats. There is no hub session and no warden plugin.

Read first, in this order:

1. `DESIGN.md`: the settled design, merged from the 2026-10-11 to 2026-10-17 sidecars and ruled on 2026-10-18. Every decision is there; do not re-litigate it in chat, propose a change to the doc instead. §15 is the open list.
2. `SPIKE.md` and `RC-SPIKE-2026-10-17.md`: what was verified against the real engine, and the numbers. `DESIGN.md` §13 carries the facts that still shape the design.
3. `BUILD-PLAN.md`: what can be built now, in order, what each step waits on, and what needs the owner. Keep it current as steps land.
4. Before designing anything that rests on external-subagents behaviour (questions, holds, leases, relays), its own docs in `../external-subagents/docs/`.

## Layout

- `mod/`: the Claude Code mod, with two roles picked by `userConfig.role`: `client` (terminal chats) and `agent` (Anthropic agents fleetd launches: the `fleet_*` stubs and the hardened `fleet_git_*` tools, run only on fleetd's `PreToolUse` verdict). Both are built; `mod-warden/` was retired on 2026-11-04.
- `fleetd/`: Node 22 daemon (socket, SQLite via `node:sqlite`, template engine and routing rules, policy evaluator, the sandboxed Anthropic launcher under `src/anthropic/`, ESA integration). Steps 1, 2 and 4 are built in TypeScript under `fleetd/src/`, tests under `fleetd/test/` (`BUILD-STATUS.md` has where the build stands); the repo root is an npm workspace and ESA is vendored into the root `node_modules` (STEP-1-PLAN.md §1 "As built"). Run `npm test` and `npm run check` in `fleetd/`, with `PATH=/usr/bin:$PATH` while a Node 24 comes first on PATH (it breaks the native addon). Live Anthropic tests: `FLEET_LIVE_ANTHROPIC=1 FLEET_LIVE_TOKEN_FILE=~/.config/fleet/accounts/owner.token`.
- `*/.claude-plugin/types/`: laid by the engine on each load; already gitignored by the engine. Do not edit.

## Working rules

- Validate before launching anything: `claude plugin validate mod`. A `$` passed to a helper must be a top-level function; two unmatched `on('session.start')` registrations are refused.
- Type-check with `tsc -p mod` once the types are laid (they are).
- Anthropic agents are `claude -p` processes launched by fleetd: never `--bare` (it disables every hook) and never `--dangerously-skip-permissions`, since fleetd's answer to the wire `PreToolUse` hook is the mechanism. The launch lines are in `DESIGN.md` §11a.
- An interactive spike or issue-chat session starts only in a git root that is already trusted, and under a fresh environment (`env -i` plus home, path, locale, `TERM` and the runtime dir), or it never registers its socket. Name spike sessions distinctly and remove them when done: `claude agents --json --all` lists them, `claude stop <id>` and `claude rm <id>` clean up a background one, and `SIGTERM` ends and archives a Remote Control session.
- The local endpoint at `localhost:11434/v1` is llama-router, a semi-custom llama.cpp front-end, not Ollama. Flash-Next is usually the loaded model; do not trigger swaps casually, the GPU is shared with the user's other work.
- Spike logs live under `~/.cache/fleet/spike/`; production state will live under `~/.cache/fleet/` and config under `~/.config/fleet/`.

## Testing

- Mod behaviour: `claude plugin test mod` (`*.test.ts`, imports from `claude-code/testing`).
- fleetd: Node's test runner with an in-memory SQLite; a fake router (external-subagents ships `test/fake-router.ts`) or a fake ESA engine; the fake `claude` in `fleetd/test/helpers/fake-claude.mjs`, which speaks stream-json and the control protocol (its header lists where it differs from the engine).
- Engine behaviour that the test kit cannot fake: a short-lived `claude -p` or interactive session with a debug file, as in the spikes.
