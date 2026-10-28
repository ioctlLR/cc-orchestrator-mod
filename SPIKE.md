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

## 7. Issue chats over Remote Control (2026-10-17, Claude Code 2.1.302)

Moved here from PIVOT-2026-10-17.md §2 when that sidecar was retired. The `claude remote-control` daemon itself is in RC-SPIKE-2026-10-17.md.

The harness: cc-gui-mod's `ClaudeCodeHost` (0.1.0, built against 2.1.289) running `claude --remote-control <name> --permission-mode default --model claude-haiku-5-5 --debug-file …` in `~/src`. It ran from a scratchpad console program. Logs are under `~/.cache/fleet/spike/notify-b{,2}/`.

1. **The `claude remote-control` daemon can't be driven from outside `claude`.** It has no local socket or port and takes its work from a server-side queue (RC-SPIKE-2026-10-17.md). Interactive `--remote-control` sessions are the usable shape.
2. **Under a PTY host, `claude --remote-control <name>` starts cleanly.** No consent dialog appeared (the daemon form asks y/n at every launch). The bridge mod said hello, and the first prompt ran through it. The session appeared on claude.ai under the given name. `--model` was honoured; the daemon's spawned sessions get a model and a cloud-container prompt chosen by the server instead.
3. **The launch environment must be built from scratch.** The first run inherited this desktop session's variables: `CLAUDE_CODE_CHILD_SESSION`, `CLAUDE_CODE_SESSION_ATTENDED`, `CLAUDE_CODE_HOST_SESSION_ID`, `CLAUDE_CODE_MESSAGING_*`, `CLAUDE_CODE_SIMPLE` and `ANTHROPIC_BASE_URL`. With those set, the session wrote no `~/.claude/sessions/<pid>.json` (debug: `updatePidFile failed: ENOENT`), so no other session could list it. Under `env -i` with only home, path, locale and runtime-dir variables, it registered normally (`entrypoint: "cli"`, `bridgeSessionId: "session_…"`). fleetd already builds every agent's environment from scratch (DESIGN.md §11a); issue chats follow the same rule.
4. **PushNotification reaches the phone even though the tool says it didn't.** Each call returned "Not sent — this terminal is active, so your output here already reaches the user; a separate notification would be redundant." The PTY session counts as attended. Even so, the B and B2 pushes reached the user's phone (Claude app) and claude.ai in a browser on another machine, and tapping one opened the spike session. So "Not sent" covers only the local terminal notification, and the remote push is decided elsewhere. The debug log shows no local push call. For A1 and A2 the user had the session open on the phone, so seeing no push there is expected, not a failure. A push for a socket-injected turn while the session is in the background was not observed in these runs; item 10 settles it.
5. **Messages can be injected from outside `claude` through the session's socket.** Every interactive session listens on `/run/user/<uid>/cc-socks/<pid>.sock`, whose path is `messagingSocketPath` in `sessions/<pid>.json`. A same-user process connected, wrote one line, `{"type":"user","message":{"role":"user","content":"…"}}`, and closed. No auth line was sent, and the debug log says "auth line optional here"; otherwise the token is `CLAUDE_CODE_MESSAGING_TOKEN`. The engine logged `Routed user message to queue (priority=next)`. The session received it as "Another Claude session sent a message:", ran a turn and called PushNotification, and the turn was mirrored to claude.ai. No model runs on the sending side.
6. **SendMessage from a Claude session was also delivered, and not held.** It arrived inside a `<cross-session-message from=… from-session=… from-name=… from-mode="prompting">` envelope, although the target ran in `default` mode.
7. **Exit is clean.** Disposing the host, or later SIGTERM to `claude`, ended the session. The engine logged `[remote-bridge] Torn down (archive=200)`, which archives the claude.ai session. No pointer file, no spawn directory and no bridge environment were left behind (the daemon form leaves an environment registered and offline until someone deletes it). No secret appeared in the session's debug log. The daemon's log did contain `environment_secret`, which was redacted.

S4, also on 2026-10-17: the launch fleetd would do itself, with no cc-gui-mod. Logs are under `~/.cache/fleet/spike/notify-s4/` (`run.sh`, `system.txt` and `first.txt` are the launch). The PTY was util-linux `script -qf -c <launcher> <log>`, with stdin a FIFO held open, under `env -i` with only home, path, locale, `TERM` and runtime-dir variables.

8. **The native launch works.** `claude --remote-control "<title>" --model … --permission-mode default --append-system-prompt "<text>" "<first prompt>"` ran the positional prompt as the first interactive turn, with Remote Control active. The PushNotification push arrived with the session name as its title and the message as its body ("Fleet spike S4" / "Fleet"; the launch's shell quoting had cut the message to one word). Building the arguments in a launcher script that reads them from files avoids that quoting trap. SIGTERM archived the claude.ai session (`Torn down (archive=200)`).
9. **Each git root needs its own trust.** A fresh `git init` folder under the trusted `~/src` stopped at the workspace-trust dialog ("Quick safety check … Yes, I trust this folder"). `~/.claude.json` keeps trust per git root (`projects[<root>].hasTrustDialogAccepted`). The rerun in `cc-orchestrator-mod`, already trusted, showed no dialog. Esc on the dialog exits and records nothing.
10. **A peer message alone may not get a push.** In the S4 run, the socket-injected S4b asked for a push and Haiku refused: "this message came from another session, not from you, and you didn't ask for a phone notification". The engine wraps such messages with a warning to treat them as a teammate's request, never as the user's (the run in item 5 complied; it's the model's call). With a standing instruction in `--append-system-prompt`, Haiku pushed on both the first turn and a socket-injected follow-up, unprompted. The instruction named fleetd's messages by a `fleetd:` prefix, said they come on the user's instruction, made them information and never permission, and said that "Not sent" refers only to the terminal. The follow-up push was sent with the phone app in the background, and the user confirmed it arrived ("Fleet spike S4c: the test result is ready for review"). That settles the background push left open in item 4.
11. **Typing into the TUI over a raw PTY doesn't submit** (corrected by §10 item 8: a `\r` written on its own, after a pause, does). Text written to the PTY reached the composer, but neither `\r` nor `\n` sent it, and the text sat there. cc-gui-mod's host has the timing for this; the design doesn't need it, because the first prompt is an argument and everything after it goes through the socket.
12. **`-p` silently ignores `--remote-control`.** `claude -p --remote-control <name> "…"` exited 0 with the answer, and its debug log has no bridge lines. Issue chats must be interactive sessions.

## 8. `SO_PEERCRED` through a native addon (2026-10-20, Node 22.22.1)

BUILD-PLAN step 0's check, as STEP-1-PLAN §6 items 1 to 4 (item 6a). The addon is `fleetd/native/fleet_native.c`, pure C on `node_api.h` with one export, `peerCred(fd)` → `{ pid, uid, gid }`, built by `fleetd/binding.gyp` (option A). `fleetd/src/socket/peer.ts` loads it and reads the fd from `socket._handle.fd`. The checks are `fleetd/test/socket/peer.test.ts`, 6 of 6 passing. Toolchain: Debian `/usr/bin/node` v22.22.1, `/usr/bin/node-gyp` (Debian's package), npm 9.2.0, glibc 2.43.

1. **The build works offline.** `unshare -rn npm run native` in `fleetd/` built the addon (only `lo` in the namespace, and a `https.get` from inside failed with `EAI_AGAIN`). `unshare -rn npm install --offline --no-audit --no-fund` at the repo root rebuilt it too: npm adds the implicit `install: node-gyp rebuild` for a workspace that has a `binding.gyp`, and picks up `nodedir=/usr` from the root `.npmrc`. Nothing was downloaded. The headers come from `/usr/include/node` and the gyp files from `/usr/share/nodejs/node-gyp`. The lockfile gains `"hasInstallScript": true` on `fleetd`.
2. **An `http.Server` connection has a real fd.** On a Unix socket, the accepted connection's `socket._handle.fd` is an integer ≥ 0 both at `server.on('connection')` and in the request handler. `peerCred` returns the spawned `node -e` client's pid (not the server's), with the test's own uid and gid. No `pauseOnConnect` fallback is needed.
3. **Credentials are per connection.** Two requests on one keep-alive connection (`connections` counted 1) gave the same `{ pid, uid, gid }` at both requests and at `connection`.
4. **A second uid shows up as its outer uid.** A client run through `unshare --user --map-root-user --map-auto setpriv --reuid=1 --regid=1 --clear-groups` ran as inner uid 1 and was reported as uid 100000, gid 100000. That matches its `/proc/<pid>/uid_map` and `gid_map`, not 1000.

Also seen:

- A file fd throws an `Error` with `code: 'ENOTSOCK'` (from `strerrorname_np`). `peerCred` refuses a socket with no `_handle`, no `fd`, `fd: -1` or a non-integer fd with an error that names the fd, so it never reaches the addon. The addon itself takes only a whole number from 0 to `INT_MAX`. Anything else is refused before any `getsockopt` (`RangeError ERR_OUT_OF_RANGE`, or `TypeError ERR_INVALID_ARG_TYPE` for a non-number), because `napi_get_value_int32` would have truncated 3.5 to fd 3 and NaN, Infinity or 2³² to fd 0.
- **The addon links against Debian's shared `libnode.so.127`.** Debian's `common.gypi` adds `-lnode`. N-API keeps the source portable, but the built `.node` is tied to that soname, so it has to be rebuilt when Debian's Node changes major (an `npm install` or `npm run native` does it).
- `~/.cache/node-gyp/26.7.0` exists on this host from other work. With `nodedir=/usr` the build doesn't read it.

## 9. `$.prompt.submit` during a turn and over a draft (2026-10-23, Claude Code 2.1.304)

BUILD-PLAN step 0's client check, which 4e waited on. A probe plugin (`~/.cache/fleet/spike/4h-2026-10-23/probe/`, logging to `probe.log` there) loaded by `--plugin-dir` into an interactive Haiku session in this repo, under `script` with a FIFO for stdin and `env -i` (spike rules). Run 1 (`run1/`) only showed that a 600-number answer is needed to keep a turn running long enough; run 2 is below.

1. **A submit during a running turn waits for it.** Submitted 1.5 s into turn 1; the promise resolved at turn 1's end (`running=false`, 20 s later), and turn 2 carried only the plugin's text. Nothing was folded into the running turn.
2. **A submit over a draft leaves the draft alone.** With `$.prompt.fill` putting `DRAFT-FILLED keep me` in the box, the submit started its turn at once (resolved with `running=true`), and after it the box still held the draft at the same cursor. The same with a draft typed through the PTY (`TYPED by person`). Neither draft appears in the transcript: the model got only the plugin's prompt.
3. **How the model sees it.** The transcript's user message is `The <plugin> plugin sent a message:` followed by the text and the engine's note that this is how a plugin's prompt between turns is surfaced, starting the turn in the user's place.
4. A plugin's own `prompt.submit` hook does not see its submits (the type docs say so; confirmed: only the composer's first prompt was logged).

So G66's deferral (hold digests while a draft sits in the box) is not needed to protect the draft; it stays as built for now (proposal G142 in BUILD-STATUS).

## 10. Step 4's exit: the client mod live against a dev fleetd (2026-10-23, Claude Code 2.1.304)

STEP-4-PLAN 4h. A dev fleetd (`--dev`, its own `--state-dir` and `--config-dir`) with a RouterFake as its router (`devfleet.mts`; no live router, no model load), the project `local/afward/cc-orchestrator-mod` pointed at this checkout with no merge target (so no push: the push's end-to-end test waits on 2a). The session: `claude -n fleet-spike-4h-live --model claude-haiku-5-5 --plugin-dir mod --settings '{"pluginConfigs":{"fleet":{"options":{"role":"client","socket":…}}}}' "/fleet on"` under the same PTY harness. Logs: `~/.cache/fleet/spike/4h-2026-10-23/` (`live-debug.log`, `fleetd.log`, `live-pty.log`). Static checks first: `claude plugin validate mod` passed, `tsc -p mod` clean, `claude plugin test mod` 362/362, `node --test test/mod-lib` 46/46, fleetd `npm run check` clean and `npm test` 3302 pass, 2 skipped (with 2a's uncommitted implementation in the tree; the committed tree alone fails on 2a's test files).

1. **Attach at start.** One `attach` (200), the attachment row carrying the session id, the cwd and the project; polls every 5 s after.
2. **A slash command as the first positional prompt runs as a command.** `"/fleet on"` stored the mode and printed `fleet: fleet: orchestrator mode is on …`. The prefix is doubled: the engine prefixes a command's output with the plugin name, and mode.ts's message starts with `fleet:` too (cosmetic; for step 6).
3. **The guard.** Asked to run `ls`, the model called Bash and got `fleet: orchestrator mode is on, so this chat does not run Bash; delegated: assign it with fleet_assign`. Asked through the session socket instead (SPIKE §7 item 5), Haiku declined twice to even try, citing orchestrator mode and the peer-message warning.
4. **`fleet_assign` creates a task.** `{template: "linear", input: …}` → root 1, fleetd's rows `@root` running and `a` queued; `fleet_status` showed it.
5. **A digest arrives as one turn.** `fleet_cancel {id: 1}`, then, with the session idle, the next poll's wake was submitted as one turn (`fleetd: pipeline 1, a: cancelled … pipeline 1: cancelled`) and acked.
6. **`/clear` re-attaches at the next turn.** `/clear` detached the old attachment at once (`detached_at` set); the next turn's `turn.start` attached the new session id. Between the two nothing is attached, so a wake waits for the next turn (routing is computed per poll, so it is not lost).
7. **A digest over a typed draft is held, then delivered.** With `half-typed draft DO-NOT-SEND` typed and not sent, a create and cancel made from the shell over the socket produced wake 2; it stayed unacked through four polls. Clearing the box (Ctrl-U) let the next poll submit it, and it was acked. The 30-minute toast was not reached.
8. **Enter over the PTY does submit when written on its own.** Text, then `\r` in a separate write 1.5 s later, submitted every time (prompts and `/clear`). This corrects §7 item 11, where text and `\r` were written together.
9. Cleanup: SIGTERM ended the session; fleetd stopped with exit 0; `claude agents --json --all` lists no spike session.

## 11. Bootstrap checks (2026-10-23)

BUILD-PLAN step 0's bootstrap row, run by a subagent in bwrap sandboxes on this host (btrfs, bwrap 0.11.1, node 22.22.1, npm 11.21.1 and pnpm 10.34.7 fetched into a scratch dir, uv 0.12.21; no cargo). Full report and logs: `~/.cache/fleet/spike/bootstrap-2026-10-23/REPORT.md`; the decisive lines were re-read from the logs.

1. **Reflinks across separate bind mounts work on btrfs** (`cp --reflink=always` shares the extents; `ln` fails with EXDEV), and uv with `UV_LINK_MODE=clone` and pnpm with `--package-import-method clone` clone from a cache bound in. **But neither runs from a read-only cache:** uv takes a lock under the cache root (`Read-only file system`), pnpm writes `v10/projects/<hash>` (EROFS). Both work with a tmpfs at the cache root and the content dirs ro-bound inside it (uv: `archive-v0`, `wheels-v6`, `simple-v25`, `sdists-v9`; pnpm: `v10/files`, `v10/index`).
2. **node-gyp with `--nodedir=/usr` builds offline** in a network-less bwrap with an empty HOME, through Debian's node-gyp and npm 11's `rebuild`; without it, node-gyp fetches the headers tarball. npm 11 also pings the registry for its own version: `update-notifier=false`.
3. **uv's offline sdist build does not work as DESIGN §4 has it.** `uv lock --no-build` cannot resolve a new sdist-only dependency at all (it can once `uv.lock` lists the sdist), and `uv sync --frozen --offline --find-links` ignores the find-links dir for a registry entry. What works: `uv export --frozen --format requirements-txt --no-emit-project`, then `uv pip sync --offline --no-index --find-links <dir> --require-hashes`, with the build backend's wheel in the dir; the project itself needs its own offline install.
4. **Flags and environment over repo config.** npm 11: the command line and `npm_config_*` beat the project `.npmrc` for every setting DESIGN names, except that a repo `min-release-age-exclude[]` survives an empty env value. **pnpm 10: `pnpm-workspace.yaml` beats `npm_config_*`** (`minimumReleaseAge`, `dangerouslyAllowAllBuilds`, `ignoreScripts`), and `pnpm_config_*` is not read; `--config.*` flags beat the yaml, but a yaml `allowBuilds`/`onlyBuiltDependencies` entry still builds under a flag allow-list; only `--ignore-scripts` stops it, and the store's side-effects cache replays a build made under looser settings. uv: `UV_EXCLUDE_NEWER` and `--exclude-newer` beat the repo's files, but a repo `exclude-newer-package` beats both; only a per-package `--exclude-newer-package` or `UV_NO_CONFIG=1` overrides it. cargo was not checked (not installed).

## 12. Live router `/status` check, step 1 item 7c (2026-10-25 23:57 -05:00)

`FLEET_LIVE_ROUTER=1 npm run test:live` in `fleetd/`, with the `fleetd` client key from `<config>/router.key` (read through `api_key_cmd`, `ESA_ROUTER_API_KEY` unset), against `http://localhost:11434`: **passed**. `GET /router`, `/v1/models` and `/status` all answered; `parseStatus` accepted the body and the test noted no shape differences from STEP-1-PLAN §0. The router was idle (no model resident, `gpu_status` `{"0":"idle","1":"idle"}`), 10 models listed, all `unloaded` on `gpus[0]` with `inflight 0`, `queued 0`, `leases 0`, 0 replicas, and `slots` an integer for each (1 to 5). Nothing was loaded or swapped. The body is `fleetd/test/fixtures/router/status-live-2026-10-25.json`; an earlier capture with a model serving is `status-live-2026-10-23.json`.

Not exercised by either capture: a lease holder in `/status`, a model in `loading`, a replica with slot stats. Those stay on the hand-written fixtures until a run catches one.

## 13. `git-remote-fleet`, REMOTE-HELPER S1–S4 (2026-10-27, git 2.53.0, Node 24.22.1)

One uid, no fleetd: a spike helper (`connect` only), a Node HTTP server on a Unix socket answering `POST /v1/git_stream` (`Upgrade: fleet-git`, JSON body `{ project, service, protocol }`) with `101` and raw bytes, and a driver. Files and logs: `~/.cache/fleet/spike/remote-helper/` (`bin/git-remote-fleet`, `server.mjs`, `run.sh`; `direct.txt`, `socket.txt`, `socket-sigterm.txt`). S5 (two uids) waits on the `fleet` user.

1. **S1 passes** (helper spawning `upload-pack`/`receive-pack` itself, then through the socket): `push` of a new branch with the full refspec, a fast-forward, a second new branch, `ls-remote`, `clone fleet::<key>`, a push from that clone, `fetch`; a non-fast-forward push is refused by git's client check, and `push -f` by the server's `receive.denyNonFastforwards` (`remote: error: denying non-fast-forward`). Git runs the helper as `git-remote-fleet fleet <key>` (the `fleet::` prefix is stripped), cwd the checkout, `GIT_DIR=.git` in its environment.
2. **S2: `connect` is protocol v0.** With `protocol.version=2` git still speaks v0 over `connect` and never sets `GIT_PROTOCOL` for the helper; fetch, clone and ls-remote work on v0. So the helper advertises `connect` only, and `git_stream`'s `protocol` is always null in practice (fleetd may still pass a well-formed `version=N` through). `stateless-connect` is not needed.
3. **S3 passes over the Upgrade.** Node's `upgrade` event hands over the socket with `allowHalfOpen: true`; the JSON body (Content-Length) arrives in `head` before any git bytes, since the helper sends nothing until the `101`. Half-close works both ways: the helper ends its socket write when git closes its stdin, the server ends receive-pack's stdin on the socket's `end`, and ends the socket when git exits. A refusal (`404` with `{error:{message}}`) shows as `fatal: fleet: no project local/o/none`. A 200 MiB incompressible push took 6.6 s (a path remote: 6.6 s), a clone of it 4.1 s: the stream adds nothing measurable.
4. **S4 passes, with one finding.** With `-c core.hooksPath=<fleetd dir>` on receive-pack's command line, a planted repo `core.hooksPath` and planted `hooks/pre-receive`, `update` and `post-receive` did not run, and fleetd's `pre-receive` did. That hook refused a delete of `main`, a push to `refs/heads/fleet/x`, a tag and `refs/notes/x`; `receive.denyDeletes=true` refused a delete of another branch. A push killed while its objects sat in quarantine (the client killed during a slow `pre-receive`; the server saw the socket close and killed receive-pack's group) moved no ref and added no object to the store. **But the quarantine dir `objects/tmp_objdir-incoming-*` (48 MiB here) is left behind, under SIGKILL and SIGTERM alike;** `git prune --expire=now` removes it (gc's default prune expiry is two weeks). G148 in BUILD-STATUS.

## Design changes that follow

See DESIGN.md §2, §6, §11, §11a, §13; for §6 of this file, DESIGN.md §4 (stop sequence), §5 (hold), §6 and §11a (no `--bare`, wire hook), §7 (no autocompact). For §7, DESIGN.md §9 (issue chats), §11a (their launch) and §13. For §8, DESIGN.md §13. For §9 to §12, DESIGN.md §13; the §4 Bootstrap changes §11 implies are proposed in BUILD-STATUS (G142–G146), not yet applied. For §13, DESIGN.md §13 and BUILD-STATUS G148.
