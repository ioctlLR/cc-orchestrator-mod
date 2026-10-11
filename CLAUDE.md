# cc-orchestrator-mod

A Claude Code mod plus a local daemon that run an agent fleet. The chat session delegates; a detached hub session runs the Anthropic agents (judges, Fable, Haiku calls); `fleetd` routes by rule, evaluates every tool-call policy, and launches local-model workers as `claude -p` processes (not `--bare`) pointed at the local endpoint's Anthropic Messages API, answering their wire `PreToolUse` hook on the process pipes.

Read first, in this order:

1. `DESIGN.md`: the settled design. Every decision is there; do not re-litigate it in chat, propose a change to the doc instead.
2. `SPIKE.md`: what was verified against the real engine on 2026-10-09 and the numbers.

## Layout

- `mod/`: the Claude Code mod, three roles (`client`, `hub`, `worker`), picked by `userConfig.role`. Spike code today.
- `mod-warden/`: the sibling warden plugin, loaded in the hub only. The engine skips a plugin's own hooks on everything its own code raised, including spawned agents' loops, so the warden's `tool.check` sees every judge call and forwards it to fleetd for the verdict. Local workers have no warden and no socket: fleetd answers their wire hook. Spike code today (still carries the worker-side warden and the tail client from the spike; both are dropped in the design).
- `fleetd/`: Node 22 daemon (socket, SQLite via `node:sqlite`, local worker launcher, policy evaluator, routing rules). Spike code today, no dependencies.
- `*/.claude-plugin/types/`: laid by the engine on each load; already gitignored by the engine. Do not edit.

## Working rules

- Validate before launching anything: `claude plugin validate mod` and `claude plugin validate mod-warden`. A `$` passed to a helper must be a top-level function; two unmatched `on('session.start')` registrations are refused.
- Type-check with `tsc -p mod` once the types are laid (they are).
- Launch spike or dev hubs from a trusted directory (`~/src`), never from an untrusted one; `claude --bg` refuses untrusted cwds. Name them distinctly and remove them when done: `claude stop <id>`, `claude rm <id>`, `claude agents --json --all`.
- Hub launch and resume semantics, permission findings and id behaviour are in `SPIKE.md`; the launch line is in `DESIGN.md` §11a.
- The local endpoint at `localhost:11434/v1` is a semi-custom llama.cpp front-end, not Ollama. Flash-Next is usually the loaded model; do not trigger swaps casually, the GPU is shared with the user's other work.
- Never pass `--dangerously-skip-permissions` to a hub. The warden's `allow` is the mechanism.
- Spike logs live under `~/.cache/fleet/spike/`; production state will live under `~/.cache/fleet/` and config under `~/.config/fleet/`.

## Testing

- Mod behaviour: `claude plugin test mod` and `claude plugin test mod-warden` (`*.test.ts`, imports from `claude-code/testing`).
- fleetd: Node's test runner with an in-memory SQLite and a fake endpoint.
- Engine behaviour that the test kit cannot fake: a short-lived `--bg` hub with a debug file, as in the spike.
