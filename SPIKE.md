# Spike results — 2026-10-09, Claude Code 2.1.295

What was run: the stub mod in `mod/` (both roles), the sibling gate in `mod-gate/` (renamed `fleet-warden` in `mod-warden/` on 2026-10-09; log excerpts below keep the old name), the minimal daemon in `fleetd/` (socket, SQLite, one streaming loop, tail client). Logs went to `~/.cache/fleet/spike/`. Every spike session was stopped and removed afterwards.

## 1. Hub as a background session

| Question | Result |
|---|---|
| Does `claude --bg` start idle with no prompt? | Yes: `backgrounded · <id> · fleet-hub-spike (idle — send a prompt to start)`. |
| Does `session.start` fire with no prompt? | Yes, immediately. `surface=terminal`, `isInteractive=true` even while detached. |
| Do `$.clock.every` timers keep running? | Yes, indefinitely, with no turn ever running. |
| Does a `$.process.spawn` child loop keep running? | Yes, for the session's life. The child dies on stop and on hot reload and is respawned by the next `session.start`. |
| Does `$.agent.spawn` work from a timer? | Yes. A Haiku probe answered in 0.6–1.6 s; `turn.complete` carried its `agentId`. |
| Does `$.prompt.submit` wake the hub's main loop? | Yes (one Haiku turn). |
| Test 5: does a plugin's hook see a worker the main loop spawned via the Agent tool? | **Yes.** Both `fleet` and `fleet-gate` saw its `Read` and `Bash` calls with `origin = { plugin: "engine", tier: "core" }` and `agentId` set; the Bash call was denied by policy (`hub-debug3.log`, 16:54:38). Unlike a `$.agent.spawn` worker, there is no re-entry skip. |
| Does the hub load the user's installed plugins? | **Yes.** `skins@hellosverre-mods` hooks and the built-ins `cc-plugin-agents-md` and `cc-plugin-diff` ran in the spike hub (`hub-debug3.log`). |
| `--session-id`? | Ignored: "`--bg` manages the session id". The id comes from `claude agents --json`. |
| Resume after `claude stop`? | Bare `claude --bg --resume <full uuid>` continues the same id and restores the saved flags (`-n`, `--plugin-dir`, `--settings`, `--model`, `--permission-mode`). Any flag passed with `--resume`, or a short id, starts a copy under a new id. |
| Hot reload? | Works: `--plugin-dir` folders are watched in a background session. |
| `userConfig` via `--settings`? | `{"pluginConfigs":{"fleet":{"options":{"role":"hub"}}}}` is read. |
| Workspace trust | A `--bg` launch refuses an untrusted cwd. The hub is launched from a trusted directory. |
| System prompt sections composed for the hub | `lean_body, communication, pronouns, action_caution, session_guidance, memory, env_info_simple, bg-session, context_management, act_dont_rederive, heron_brook, total_tokens`: already the lean variant. |

## 2. Permissions and gating

| Question | Result |
|---|---|
| Do a plugin's own `tool.call` / `tool.check` hooks see its own `$.tool.call`? | **No.** Debug log: `hooks module fleet@inline tool.check skipped: re-entry (the plugin's own code raised it; origin fleet)`. |
| Do they see the loop of a worker the plugin spawned with `$.agent.spawn`? | **No**, same skip, for every call in that loop. `turn.complete` for that loop is still delivered. |
| Does another plugin's hook see those calls? | **Yes**, as `nested in fleet`, with `next.origin = { plugin: "fleet", tier: "user" }` and, for a spawned worker's loop, `agentId` set. Hence `mod-gate/`. |
| Is the `tool_use_id` I pass to `$.tool.call` kept? | **No.** The engine mints `toolu_plugin_<hex>`. Correlation has to come from elsewhere (tool + input against fleetd's pending requests; `agentId` for workers). |
| Does a hook `allow` override an engine `ask`? | **Yes.** `tool.check Bash ...: ask -> allow by plugin fleet-gate`; a `touch` outside the hub's cwd ran with no dialog and no `--add-dir`. |
| Does a hook `deny` override a settings allow rule? | **Yes.** `allow -> deny by plugin fleet-gate`; the worker saw the reason as a tool error and reported it. |
| What hangs a detached hub? | Any `ask` that reaches the dialog. The call blocks; timers and other work continue. |
| `Bash(touch:*)` rule with a path outside cwd? | The rule matched, but the write-outside-cwd check still asked. The gate's `allow` is what prevents it. |
| Is `$.agent.spawn` gated? | It is an `Agent` tool call under the hood; the gate must allow `subagent_type` `fleet:*`. |
| Is `$.session.send` gated? | It is a `SendMessage` tool call under the hood (`to: uds:/run/user/1000/cc-socks/<pid>.sock`). In a `-p` client the engine's own verdict was `deny`; the gate's `allow` made it deliver. |
| Bypass mode for the hub? | Launching with `--dangerously-skip-permissions` was refused by this session's classifier, and is not needed: the gate's `allow` does the job with a smaller blast radius. |

## 3. fleetd and the local loop

- Node 22 `node:sqlite` works (experimental warning only).
- Flash-Next streamed over `/v1/chat/completions` with `tools` and `reasoning_effort: low`; tool-call deltas assembled by index.
- Push path worked: fleetd event → tail client stdout → hub mod → `$.tool.call(Read)` → `POST /tool_result` over the socket. Round trip 26 ms.
- Timings for one task: first turn 21.2 s with time-to-first-token 18.4 s (684 prompt tokens, cold); second turn 1.5 s with 368 cached prompt tokens; 52 completion tokens. The first-turn cost is warm-up on the loaded model, worth recording per model in the scheduler.
- Result: `Document title: "Fleet orchestrator mod — design"; section 1 lists 5 bullet points.` Correct.

## 4. Client role

- The chat allowlist guard denied Bash; Haiku reported the reason verbatim.
- `$.session.send` from a `-p` client reached the hub once the gate allowed SendMessage: hub `session.receive` saw `origin={"kind":"peer","plugin":"fleet"}`.
- The delivered text is wrapped: `<cross-session-message from="uds:..." from-name="src-f9" from-mode="prompting">\n<body>`. Matching on the body is required; an unconsumed delivery costs a hub model turn (observed).

## 5. Checks during the second design review (2026-10-09, Claude Code 2.1.296 installed)

- bubblewrap: `bwrap` 0.11.1 at `/usr/bin/bwrap`; `bwrap --ro-bind / / --unshare-net true` succeeds although `kernel.apparmor_restrict_unprivileged_userns = 1` (the distribution's AppArmor profile for bwrap permits it).
- Read-only git dir in the sandbox: a linked worktree bound read-write and the main repo's `.git` bound read-only. `git status`, `git diff` and `git log` work (status skips its index refresh rather than failing). `git update-ref` fails with `Read-only file system`.

## Design changes that follow

See DESIGN.md §2, §6, §11, §11a, §13.
