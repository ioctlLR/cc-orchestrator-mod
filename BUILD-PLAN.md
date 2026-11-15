# Build plan

## For humans

What changed: 2026-11-08 09:25 -06:00: bootstrap asks wired (G423); D-P10's R5 report, QA's Gradle runs and the prompt line built; a live QA job passed. 2026-11-08 08:20 -06:00: D-P10's Android support is built, not deployed (effbdbd; D-P10-PLAN.md "As built" and "To make it live"). QA's Gradle runs wait on ESA's per-job env. 2026-11-06 23:35 -06:00: 4b deployed with the prompts session (88ac57d); Android support planned in D-P10-PLAN.md (waits on the owner's rulings, after the remote week). 22:18: item 4b is built (not deployed): an ask's issue and push go out at once, and only chats with orchestrator mode on or `/fleet notify on`, plus the chat that assigned a pipeline, get fleet digests. 2026-11-06 21:37 -06:00: new item 4b (asks raise their push at once; only orchestrator-mode or `/fleet notify on` chats get fleet notices), from the first fleet check on 27B. 2026-11-05 16:59 -06:00: step 3 is complete: all four live runs pass after your rulings on L2 (SPIKE.md §16). 2026-11-05 16:00 -06:00: step 3's live runs started on your go-ahead. 2026-11-05 12:50 -06:00: steps 3 and 7 are built and reviewed; what's left is 3l (the live runs, your go-ahead) and your O7 checklist as `fleet` (both in the table below). 2026-11-05 10:05 -06:00: steps 3 and 7 are planned (STEP-3-PLAN.md, STEP-7-PLAN.md); neither needs anything from you to start building; step 3 needs your go-ahead for about $10 of live runs at its end, step 7 a checklist you run as `fleet` (O7). 2026-11-05 06:38 -06:00: step 2 is complete (the live exit run passed), and D-P8 is folded into DESIGN.md, so step 5 starts with its spikes. 2026-11-04 13:26 -06:00: step 2's Anthropic half (item 4, 4a–4l) is built and reviewed on `build/step-2`; fleetd's suite passes (5127, 4 skipped) and the mod's (495 + 161). Its live runs wait on your token setup (O1, below). Steps 3 and 7 can start. 2026-11-04 07:12 -06:00: you approved D-P8 (DESIGN.md §15): notices go to a web-app inbox with Web Push, conversations go through a claude.ai connector, and approvals happen only in the web app. That replaces issue chats, so steps 5a and 5b become one step 5 and N-P4, N-P6 and N-P2 no longer need ruling. Your `setup-token` token is in place, and the A-S checks passed (07:22): step 2's Anthropic half can start. Three findings change how it is built (DESIGN.md §11a and §13): the token goes into the sandbox through a pipe, the agent role's tools must pass through the permission step, and an outage reads as `success` unless fleetd checks `is_error`. The 3-hour held approval passed too. 2026-11-02 09:34 -06:00: step 2's item 10 is built, so a closed pipeline keeps its evidence and every deny and ask records a rule id. The `fleet` user and the router key are done, so of your setup only `setup-token` remains before step 2's Anthropic half. 2026-10-30 10:48 -05:00: step 2 gains one small item that does not wait on you: keep evidence past pipeline close and give policy rules stable ids, because history closed before it lands is lost. 2026-10-28 08:40 -05:00: step 4 is complete; step 2's local half is built and its exit run passes. What is left of step 2 is the Anthropic half, which needs your `setup-token`. Progress and rulings: BUILD-STATUS.md.
Human section checked: 2026-11-04 13:26 -06:00

**Read this first**

- Everything up to your own first real task can be built now: §16 steps 1–4, 6, 7 and 8. No open ruling blocks any of it.
- Build in the order below. DESIGN.md §16 says what each step contains, and each step ends runnable and tested before the next one starts.
- Your setup is done: the `setup-token` token, the router key and the `fleet` user. What remains for you is in the table below.
- Step 5 (D-P8's inbox, connector and approvals): DESIGN.md is rewritten for D-P8 (2026-11-05); next come its spikes and research. The second person's side follows it.
- Step 2 is built, its Anthropic half included (2026-11-04). What it still needs from you: the token setup (O1) for its live runs. Step 3 (real judges, Fable, Haiku and the producers) and step 7 (the `fleet` user's service) are next.

### Order

| # | Build | Starts | Waits on |
|---|---|---|---|
| 0 | Checks that need no fleet code (list in the agent detail) | those needing nothing from you **done** (2026-10-23; SPIKE.md §8–§11); the A-S checks **done** (2026-11-04, SPIKE.md §14) | your token, the router key, the `fleet` user, depending on the check |
| 1 | fleetd core: config, store, templates and routing rules, policy evaluator, socket with the peer allowlist, router monitors | **built** (2026-10-20); 7c live router check passed 2026-10-25 | nothing |
| 2 | Agents and git: local jobs through ESA, the Anthropic launcher behind the proxy, git acts, bootstrap, scheduler | **built** (Anthropic half 2026-11-04); the live Anthropic run passed; the live exit run passed 2026-11-05 (ESA pinned at 78a8056) | nothing |
| 3 | Real judges, Fable, Haiku and the Anthropic producers | **complete** 2026-11-05 16:59: 3a–3k built and reviewed; 3l live runs L1–L4 pass on the final code (SPIKE.md §16) | nothing |
| 4 | Client mod: `/fleet on`, the `fleet_*` tools, attach, digests | **built** (2026-10-23; the push's end-to-end test 2026-10-28) | nothing |
| 4b | Asks and fleet notices (DESIGN revision 2026-11-06 21:37, §2/§6/§9/§12): fleetd raises an ask's issue and push at once (drop `ask_issue_after_ms` and the aged-ask sweep); digests, ask toasts and the band's ask count reach only chats with orchestrator mode on or `/fleet notify on` (per chat, not remembered), except that the chat that created a pipeline always gets that pipeline's digests first while live; every ask notice says where to approve (the web app until step 6) | **built and deployed** 2026-11-06 (deployed 23:00 -06:00, log clean; store migration 11; an old `policy.json` with `ask_issue_after_ms` still loads, the key ignored); the band and ask toasts do not exist yet (step 6), so what 4b gates in the mod is digests and the compaction summary. Detail in BUILD-STATUS "4b" | nothing |
| 6 | UI: band, pane, `/fleet` commands (approvals at the terminal live here) | `/fleet` commands **built** 2026-11-15, not deployed (all but `guide`, G56; plus `fleet pause|resume|stop|gc` at the terminal); band, pane and toasts not started | nothing new |
| 7 | The `fleet` user's service, `fleet deploy`, GitHub tokens | **code built** 2026-11-05 (7a–7h, each test- and implementation-reviewed; the deploy integration stages this repo, installs it and starts the installed fleetd) | your checklist O7 as `fleet` (STEP-7-PLAN.md §3, exact commands) |
| 8 | End to end for you: one spec with two cards on a scratch repo, then a real task | after 7 | nothing new |
| 5 | Notifications and the Chat side (D-P8): the Worker and its uplink, the connector, the web app's inbox and approvals, Web Push, and the watchdog's alerts (owner, 2026-11-05: a host watchdog outside the fleet restarts fleetd and the router, reads their logs, deploys or rolls back, starts `claude rc`, and alerts through the Worker on its own key; a heartbeat dead-man's switch only within Cloudflare's free plan); then the second person end to end | after 4 | D-P8's spikes and research; a Cloudflare account and Google sign-in setup (you) |

### What you need to do

| What | Needed by |
|---|---|
| Run checklist O7 as `fleet` (STEP-7-PLAN.md §3, exact commands; `sudo apt install fd-find` first; O7.1 can run today) | step 7's end |
| Set the unit's limits (`systemd/fleetd.service`: 24G memory, 1600% CPU, 4096 tasks are placeholders, G539) | before O7.4 |
| Tap-through checks on your Android phone (D-P8's spikes: a push opening the Claude app) | step 5 |
| A Cloudflare account, and Google sign-in for the two addresses | step 5 |
| With the second person: installing the web app and the connector on her account | step 5's end to end |

### Not in v1, by ruling or by design

Networked agent types wait on D-P1, and fleetd rejects `network: true` until then. Writable Anthropic types wait on A-P2 and A-P4. The MCP front waits on N-P5, and everything in DESIGN.md §12b is deferred.

<!-- agents: read the whole file. Humans can stop here. -->

## Agent detail

Contents of each step are DESIGN.md §16's; this section only orders the work inside a step and names what each item waits on. The order inside steps 1 and 2 is a proposal, not a ruling: change it here if the work shows a better one.

### Step 0: checks

Engine checks follow CLAUDE.md's spike rules: a trusted git root, a fresh environment, distinct session names, cleanup afterwards, logs under `~/.cache/fleet/spike/`. Record results in SPIKE.md and update the facts in DESIGN.md §13.

| Check | Feeds | Needs |
|---|---|---|
| A-S1 to A-S8, plus on the installed version: `priority: "now"`, `interrupt`, a `hook_callback` withheld for hours (§15). **Done 2026-11-04** (SPIKE.md §14), the 3 h held hook included; a rate limit uses the documented shape | step 2, Anthropic half | the owner's `setup-token` token |
| A-S4 under D-P6: the API reached through `HTTPS_PROXY`, the wire hook and stream-json unaffected, other hosts the engine tries (a throwaway CONNECT proxy and the forwarder are enough) | step 2, the proxy and the sandbox line | the token; **done 2026-11-04** (SPIKE.md §14 item 4: no host but the API) |
| `claude setup-token` sign-in completed on another device | the second person's setup | nothing |
| `$.prompt.submit` during a running turn and over unsent typed text | step 4, digest delivery | nothing |
| `SO_PEERCRED` through a native addon in Node 22 | step 1, item 6 | nothing (two uids only to test a refusal) |
| Bootstrap: fleetd's flags and environment over each tool's repo config; reflinks from the caches across bind mounts on btrfs; node-gyp with `--nodedir=/usr` offline; uv's offline sdist build from a find-links dir | step 2, item 6 | nothing |
| The owner's push into a group-shared bare clone and `fleet`'s gc after it; `safe.directory` with a trailing `/*`; the unit's limits holding for bubblewrap children | step 2, item 2; step 7 | the `fleet` user |
| `/status` fields as DESIGN.md §5 reads them, against the live router | step 1, item 7 | the router key |
| D-P8's spikes (DESIGN.md §15 To verify, "The web app and the connector"): a Web Push tap on a `claude.ai` URL opening the Android app; a conversation ID in connector request headers; an artifact read from fleetd's agent line; Chat's sandbox `curl`ing to an upload link. Plus the Chat model honouring the wrapper (was N-S9), and the Research items | step 5 | the owner's phone for the first; the token for the third |

### Step 1: fleetd core

1. **Package.** Choose tooling first. Matching ESA and the mod is the suggestion: TypeScript run on Node 22 with `tsx`, and `node --test`. The spike `fleetd.js` is plain JS. ESA comes in as a local path dependency; `external-subagents/core` exports `dist/`, so run ESA's `npm run build` before linking. Also: `--state-dir` and the `flock` daemon lock.
2. **Config** (§12): load and watch every file, including `accounts/<name>.json` with the new `unix_user`. Reject `network: true`. Load the executable-config list from `policy.json`.
3. **Store** (§8): the SQLite schema, in memory for tests.
4. **Templates, state machine and routing rules** (§4): exercise them with fixture templates and fake performers. The real `spec`, `software` and `qa` templates come in step 2.
5. **Policy evaluator** (§6, §4a): per-segment `bash_prefixes`, the git deny list, held grey-zone calls, approval scopes, the error streak, citation validation.
6. **Socket API** (§11 channel 1): protocol version, attachment liveness, and the D-P5 peer allowlist through the native addon. Test that a `fleet`-uid peer is refused and an account's `unix_user` is accepted.
7. **Router key and monitors**: `fleet router-key set`, and discovery and monitors through the ESA engine's router client (R9). Test against ESA's `test/fake-router.ts`, a null `slots` included, and finish with the live `/status` check.

### Step 2: agents and git

1. **ESA, first half**, X1 to X7 with R1 to R5 and R8: build the engine config from `esa-profiles.json` with `project_config: false`, `api_key_cmd` and `ESA_ROUTER_API_KEY` deleted, and handle the 401 path. Wire `delegate` to the pipeline worktree, the policy hook to item 5 of step 1, the events, hold and release, and the shared lease.
2. **Git acts**: worktrees and branches, gate commits, snapshots with the `.gitignore` check, `rollback_to`, and `fleet project add` with bare clones (under the dev state dir until step 7).
3. **Egress proxy and forwarder**, shared by the bootstrap fetch and every Anthropic agent (D-P6): a CONNECT proxy with a per-sandbox host allowlist and a log of refused hosts. ESA's forwarder (`assets/forwarder.mjs`) is not exported from `core`, which exports only `bwrapArgs`: copy it, or ask ESA to export it.
4. **Anthropic half**, after the A-S checks: the bubblewrap line in its own network namespace, the launch line (§11a), the token files and `fleet token set`, the control-protocol host, the stream-json reader, stop and re-run, and the mod's `agent` role (stubs, `fleet_git_*`). The mod's spike roles (`client`, `hub`, `worker`) become `client` and `agent`, and `mod-warden/` retires.
5. **ESA, second half**, X8 to X12 with R6, R7, R9, R11, R12 and R14 to R16.
6. **Runners**: the bootstrap's fetch and build split, its policy check and resync; pre-judge, integrate, land, merge and cleanup, each with recovery.
7. **Citations and exchange dirs**, loop detection, and active time with holds excluded.
8. **Scheduler**: ordering through X3 and X4 with `swap_quantum`, wait classes, the D-P2 yield, pause and stop, per-model limits including the null-`slots` rule, the swap log, outages, and replacements from handoffs, on startup too.
9. **Templates** `spec`, `software` and `qa` as data. The step ends with §16's exit run: one card, its fact sheet written by hand, through tests ⇄ judge-tests with a fixed verdict.
10. **Evidence and rule ids** (DESIGN.md §4 Cleanup, §6 Prose and guards), before step 8's first real task: `runners/cleanup.ts` writes `tasks/<task>/evidence/` before it removes anything, the Anthropic half's transcripts included once they exist; `evidence_grace_days` joins `policy.json` for the later review, unused until then; `policy/evaluate.ts` returns a stable `rule` with each deny and ask, and `tool_calls` records it.

### Steps 3 to 8

- **Step 4** also takes the client mod's `git push fleet <base>` on `create_task` and the fast-forward after a `build` merge (§16 step 7's note). Validate with `claude plugin validate mod` and type-check with `tsc -p mod`, per CLAUDE.md.
- **Step 5** is D-P8's (folded into DESIGN.md 2026-11-05: §9, §10, §11 channel 4, §16 step 5): first its spikes and research, then the Worker, its Durable Object and the uplink, the connector tools, the web app with approvals and uploads, Web Push, and fleetd's per-channel allowlist. Issue chats (the old 5a and 5b, N-P1, N-P4, N-P6) are retired by that ruling.
- **Step 7** re-runs, once as `fleet`, what the spikes verified as the owner about sockets and the sandbox (§2b Deploy).
