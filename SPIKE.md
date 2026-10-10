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

## 6. Wire hooks, `--bare` and hook timeouts (2026-10-10, Claude Code 2.1.296)

Driver: a Node script spawning `claude -p --permission-mode dontAsk --tools Bash --output-format stream-json --input-format stream-json --verbose`, sending an `initialize` control request that registers a wire `PreToolUse` hook (`{"hooks":{"PreToolUse":[{"matcher":"Bash","hookCallbackIds":["cb-pre"],"timeout":<s>}]}}`), then one user turn asking for `touch <file outside cwd> && echo done`. The host held every `hook_callback` for a fixed time before answering `permissionDecision: allow`. Timeout cells ran Haiku on Anthropic (the hook path is engine-side); `--bare` cells ran Flash-Next on llama-router. The sibling repo `../claude-code-host` documents the protocol and measured the same hook on 2.1.251–2.1.274.

| Cell | Flags | Declared `timeout` (s) | Host held | Result |
|---|---|---|---|---|
| A | | 5 | 15 s | Failed closed at 5.005 s: `PreToolUse hook did not respond before its timeout`, tool not run, host received `control_cancel_request`, turn continued. |
| B | | 2147483 | 20 s | Allowed, tool ran, file outside cwd created: the wire allow overrides the `dontAsk` deny. |
| F | | 2147483 | 640 s | Allowed, tool ran. Past the 600 s default the host repo measured for an omitted or zero `timeout`. |
| C, C2, C3 | | 2147484, 3000000, 1000000000 | 20 s | Allowed, tool ran. The 2³¹ ms cliff the host repo measured on 2.1.268 (oversize collapses to an instant fail) is gone; whether oversize clamps was not measurable in 20 s. Safe literal: `2147483` (24.85 days). |
| D | `--bare` | 2147483 | | No `hook_callback` ever arrived. `dontAsk` denied the Bash call (`decision_reason_type: mode`). |
| E | `--bare --plugin-dir mod-warden` | 2147483 | | No `hook_callback`, and the warden's `tool.check`/`tool.call` log was not written: plugin hooks do not fire under `--bare` either. The init frame still lists the plugin as loaded. |
| E2 | `--plugin-dir mod-warden` (Haiku) | 2147483 | 5 s | Control: the warden logged `tool.call` then `tool.check` (`origin {plugin: engine, tier: core}`), so the log path works in `-p` and E's silence is `--bare`. |
| G | `--plugin-dir mod-warden --setting-sources "" --strict-mcp-config`, empty `CLAUDE_CONFIG_DIR`, `ANTHROPIC_BASE_URL` + `ANTHROPIC_API_KEY=local` | 2147483 | 10 s | Model Flash-Next via `apiKeySource: ANTHROPIC_API_KEY`, tools `["Bash"]` only, plugins: warden plus built-ins, no MCP servers, no user plugins. Wire hook fired and held; the warden's `tool.call` was entered before the wire hook answered and its `tool.check` ran after, with `beneath=allow`. First request 3141 input tokens. |
| G2 | G plus `--system-prompt "" --exclude-dynamic-system-prompt-sections`, env `CLAUDE_CODE_DISABLE_BUNDLED_SKILLS=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` | 2147483 | 3 s | As G. First request 1734 input tokens; init still lists skills `doctor` and `plugin-authoring`, 30 slash commands and six agent types from the built-in plugins (`cc-plugin-agents-md`, `cc-plugin-plugin-authoring`). The `--bare` equivalent with the default prompt (cell D) was 852. |

Follow-up in a separate session the same day: adding `CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS=1`, `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` and `--settings '{"attribution":false,"totalTokensReminder":"off"}'` to the G2 line, without `--exclude-dynamic-system-prompt-sections`, brings the prefix to 63 tokens above the `--bare` equivalent with every hook intact. That line is DESIGN.md §11a.

Other observations:

- A non-bare `-p` run without `--setting-sources ""` and `--strict-mcp-config` loaded every claude.ai MCP connector despite `--tools Bash` (cell A's init listed them). The isolation flags are not optional.
- The engine logs `[claude-code:unrecognized_model]` to stderr for a listed llama-router id and proceeds.
- From the host repo's measurements, to re-check on 2.1.296: a stdin user message during a turn is queued to the next tool boundary; without `priority` it merges into the running turn and that turn's remaining tool calls are dropped; `priority: "now"` cancels the in-flight turn at the boundary and runs the message as its own turn. The `interrupt` control request (`{"type":"control_request","request_id":"…","request":{"subtype":"interrupt"}}`) ends the turn mid-generation with `error_during_execution`, the process survives, and the next turn first answers an injected rejection notice. There is no per-tool abort for a running tool. `can_use_tool` needs `--permission-prompt-tool stdio`, has no timeout, and is suppressed under `dontAsk` and for ungated calls.
- llama-router during this spike (under active development, aliases will match before production): `/status` 404, `/props` `total_slots: 2` and `n_ctx: 200000` with `model_alias: swift-1.5-iq3_s` while `/v1/models` lists `Qwen3.8-Flash-Next`.

## Design changes that follow

See DESIGN.md §2, §6, §11, §11a, §13; for §6 of this file, DESIGN.md §4 (stop sequence), §5 (hold), §6 and §11a (no `--bare`, wire hook), §7 (no autocompact).
