# Build plan

## For humans

What changed: 2026-10-30 10:48 -05:00: step 2 gains one small item that does not wait on you: keep evidence past pipeline close and give policy rules stable ids, because history closed before it lands is lost. 2026-10-28 08:40 -05:00: step 4 is complete; step 2's local half is built and its exit run passes. What is left of step 2 is the Anthropic half, which needs your `setup-token`. Progress and rulings: BUILD-STATUS.md.
Human section checked: 2026-10-30 10:48 -05:00

**Read this first**

- Everything up to your own first real task can be built now: §16 steps 1–4, 6, 7 and 8 for your side, and the launcher part of step 5. No open ruling blocks any of it.
- Build in the order below. DESIGN.md §16 says what each step contains, and each step ends runnable and tested before the next one starts.
- You need to do four things along the way: add a router key for fleetd, make a `setup-token` token, create the `fleet` user, and later rule on N-P6 and N-P4 (table below).
- Still blocked: issue-chat lifecycle and approvals, and the second person's side as a whole. They wait for the N-P6 and N-P4 rulings and for checks done with her login and laptop.
- A set of checks can start today, alongside step 1. Some of them feed the open rulings: N-S7 feeds N-P6, and N-S6 feeds N-P5.

### Order

| # | Build | Starts | Waits on |
|---|---|---|---|
| 0 | Checks that need no fleet code (list in the agent detail) | those needing nothing from you **done** (2026-10-23; SPIKE.md §8–§11) | your token, the router key, the `fleet` user, depending on the check |
| 1 | fleetd core: config, store, templates and routing rules, policy evaluator, socket with the peer allowlist, router monitors | **built** (2026-10-20); 7c live router check passed 2026-10-25 | nothing |
| 2 | Agents and git: local jobs through ESA, the Anthropic launcher behind the proxy, git acts, bootstrap, scheduler | local half **built**, exit run passing (2026-10-28); the Anthropic half next | the A-S checks for the Anthropic half; the `fleet` user for S5 and step 7 |
| 3 | Real judges, Fable, Haiku and the Anthropic producers | after 2 | nothing new |
| 4 | Client mod: `/fleet on`, the `fleet_*` tools, attach, digests | **built** (2026-10-23; the push's end-to-end test 2026-10-28) | nothing |
| 5a | Issue chats, part one: the checks, the launcher, delivery into a chat | after 4 | nothing new |
| 6 | UI: band, pane, `/fleet` commands (approvals at the terminal live here) | after 4 | nothing new |
| 7 | The `fleet` user's service, `fleet deploy`, GitHub tokens | after 2 | the `fleet` user |
| 8 | End to end for you: one spec with two cards on a scratch repo, then a real task | after 7 | nothing new |
| 5b | Issue chats, part two: lifecycle and caps, approvals in chat, the second person end to end | when ruled | N-P4 and N-P6 (N-P2 for starting new work away from a terminal); N-S1 and N-S2 with the second person |

### What you need to do

| What | Needed by |
|---|---|
| Add a `client` key named `fleetd` to llama-router's `api_keys_file` (DESIGN.md §8) | step 1's live `/status` check; local jobs in step 2 |
| Run `claude setup-token` on your account | the A-S checks, before step 2's Anthropic half |
| Create `fleet` (home `/home/fleet`, `loginctl enable-linger fleet`, you in group `fleet`, then log in again) | the bare-clone checks before step 2's `fleet project add`; step 7 |
| Rule N-P6 and N-P4, and N-P2 if wanted (`RULINGS-DRAFT-2026-10-19.md`) | step 5b |
| With the second person: her login on the fleet host, her Windows desktop app | N-S1, N-S2, step 5b |

### Not in v1, by ruling or by design

Networked agent types wait on D-P1, and fleetd rejects `network: true` until then. Writable Anthropic types wait on A-P2 and A-P4. The MCP front waits on N-P5, and everything in DESIGN.md §12b is deferred.

<!-- agents: read the whole file. Humans can stop here. -->

## Agent detail

Contents of each step are DESIGN.md §16's; this section only orders the work inside a step and names what each item waits on. The order inside steps 1 and 2 is a proposal, not a ruling: change it here if the work shows a better one.

### Step 0: checks

Engine checks follow CLAUDE.md's spike rules: a trusted git root, a fresh environment, distinct session names, cleanup afterwards, logs under `~/.cache/fleet/spike/`. Record results in SPIKE.md and update the facts in DESIGN.md §13.

| Check | Feeds | Needs |
|---|---|---|
| A-S1 to A-S8, plus on the installed version: `priority: "now"`, `interrupt`, a `hook_callback` withheld for hours (§15) | step 2, Anthropic half | the owner's `setup-token` token |
| A-S4 under D-P6: the API reached through `HTTPS_PROXY`, the wire hook and stream-json unaffected, other hosts the engine tries (a throwaway CONNECT proxy and the forwarder are enough) | step 2, the proxy and the sandbox line | the token |
| `claude setup-token` sign-in completed on another device | the second person's setup | nothing |
| `$.prompt.submit` during a running turn and over unsent typed text | step 4, digest delivery | nothing |
| `SO_PEERCRED` through a native addon in Node 22 | step 1, item 6 | nothing (two uids only to test a refusal) |
| Bootstrap: fleetd's flags and environment over each tool's repo config; reflinks from the caches across bind mounts on btrfs; node-gyp with `--nodedir=/usr` offline; uv's offline sdist build from a find-links dir | step 2, item 6 | nothing |
| The owner's push into a group-shared bare clone and `fleet`'s gc after it; `safe.directory` with a trailing `/*`; the unit's limits holding for bubblewrap children | step 2, item 2; step 7 | the `fleet` user |
| `/status` fields as DESIGN.md §5 reads them, against the live router | step 1, item 7 | the router key |
| Issue chats the owner can check alone: N-S7 (an ask shown and answered in the app), N-S8, N-S9, `--setting-sources user` with `--tools PushNotification` (registers, pushes, keeps the mod's tools), `--plugin-dir` against an installed copy, N-S5 (token refresh near 755 min, restarts), N-S6 from the owner's phone | N-P6 (N-S7), N-P5 (N-S6), step 5a | nothing; as `fleet` again once it exists (§2b Deploy) |
| N-S1 and N-S2 | step 5b | the second person's login and laptop |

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
- **Step 5a** is the checks above plus §16 step 5's launcher, fresh environment, standing instruction, one chat per pipeline or standalone item, and delivery through the session socket with the mod as fallback. N-P1's launch is already written into §11a; the draft's addition (kill a session that never registers and raise an owner issue) can go in with it once ruled.
- **Step 7** re-runs, once as `fleet`, what the spikes verified as the owner about sockets, Remote Control and trust (§2b Deploy).
- **Step 5b** starts when N-P4 and N-P6 are ruled. Gap 1 of the rulings draft means the second person cannot approve her own spec or merge until N-P6 exists, so her end to end cannot come earlier.
