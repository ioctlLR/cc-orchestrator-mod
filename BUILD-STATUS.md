# Build status

## For humans

What changed: 2026-10-20 12:35 -05:00. Resumed at your go-ahead. Step 2's first group of tests (0a–0e, 2a, 3a, 8a) and 9a's data are in test review; step 4's first test-writers (4a, L1) have started.
Human section checked: 2026-10-20 12:02 -05:00

**Read this first**

- Step 1 is done: config, store, templates and routing, the policy evaluator and gate, the socket with the peer allowlist, router monitors, and the daemon wiring with an end-to-end test.
- On hold at your request (12:00). Resuming means the next session reviews the test files left by step 2's first group, then carries on per STEP-2-PLAN.md's digest.
- Needs you: the router key (for 7c) and the rest of your queue below.
- Rulings I made where the docs were silent are listed below. Please check them, especially the first.
- Where DESIGN.md is silent, the build follows STEP-1-PLAN.md §7's proposals (G1–G35).

### Rulings to check

| Ruling | Why |
|---|---|
| A `bash_prefixes` type can still be escaped by a command a worker writes to a file and a shell builtin re-evaluates; I documented this as a gap rather than refusing those forms | DESIGN §6: a prefix list narrows Bash, the sandbox confines it |
| An attachment id only works from the uid that attached it | otherwise any process in group `fleet` could reuse an id |
| A failed CI check with no send-back escalates instead of going on to QA | G22's rule; a CI failure must not pass silently |
| Cancel is the pipeline's own account's; retry is that account's or the engineer's; a question is answered by whoever it is routed to | §3 Accounts: engineering escalations reach the owner |
| An approval saved for a replacement session holds for that attempt only, and only for "once" scope | a retry is a new attempt; a revoke must still bite |
| Project checkouts must be absolute paths (G33) | `~` would be ambiguous between users |

### Progress

| Step | State |
|---|---|
| 1, fleetd core | built, except 7c (needs the router key) |
| 0, checks needing nothing | the `SO_PEERCRED` check is done (SPIKE.md §8); the others are next |
| 2, 4 | in progress on branch `build/step-2` (cut from `build/step-1`): the parts that wait on nothing from you; plans STEP-2-PLAN.md, STEP-4-PLAN.md |

### Asks for ESA (raise them when convenient; nothing here blocks the build)

STEP-2-PLAN.md §3 0f has the detail. Building uses the stopgaps the plan names.

| Ask | What | Stopgap meanwhile |
|---|---|---|
| R17 | The fake router's `/status` in the real router's shape, with per-model `slots` settable to null | fleetd's own `RouterFake` wrapper |
| R18 | Export the forwarder, the mount ordering and masks, and a session-file handoff for a job that has ended | fleetd copies the forwarder and imports `dist/handoff.js` by file URL |
| R19 | `ask_parent` takes fleetd's citation groups (or a caller-supplied schema), and its 500-character cap is stated | fleetd maps the flat citations into one group |
| R20 | `LeaseKeeper.renewOnce` emits `wanted` only when `wanted_by` is non-empty (confirmed, src/lease.ts:216), so a want that goes away is never cleared; emit `wanted` with `[]` when the list empties | at most one needless yield per departed waiter (cleared on `released`); 8b may refresh wants from `/status` leases |
| R21 | Security: ESA's `home_binds` (and ro/rw bind) checks are lexical only (src/config.ts:280-288, src/sandbox.ts:171): a symlinked bind source can point outside HOME (a fleetd probe got rw access to the host root this way). Realpath each source, check it, and bind the resolved path | fleetd's own bwrap lines (3b) realpath their binds; for local workers, only owner-written agent types name home binds |

### Your queue (from BUILD-PLAN.md, not on the build path until you act)

| What | Unblocks |
|---|---|
| Router key: add a `client` key named `fleetd` to llama-router's `api_keys_file`, then in `fleetd/` run `node --import tsx src/cli/fleet.ts router-key set` (it prompts with echo off, so the key stays out of shell history) and `FLEET_LIVE_ROUTER=1 npm run test:live` (read-only: no model load or swap) | step 1 item 7c, the live `/status` check; I record the result in SPIKE.md and DESIGN §13 |
| `claude setup-token` | step 0 A-S checks, step 2 Anthropic half |
| Create the `fleet` user | bare-clone checks, step 7 |
| Issue-chat checks that need the app or your phone (N-S5 to N-S9) | N-P6, N-P5, step 5a |

<!-- agents: read the whole file. Humans can stop here. -->

## Agent detail

### Resumed (2026-10-20 12:35 -05:00)

- Go-ahead given; the handoff below is being worked through. 3a's tests moved to `fleetd/test/egress/` (untracked, plain `mv`). 9a's files taken from `esa/j-3f153c` by path (`config.example/`, `fleetd/test/fixtures/config/stack/`, `fleetd/test/templates/stack.test.ts`; 10/10 pass); the job's worktree and branch are removed.
- Schema numbers (ruling): 0b owns version 2 (`effects`). 0e uses v1's existing `artifacts` table and needs no migration (one row per (task, name) is enforced in code, in one tx); if a unique index proves necessary it joins 0b's v2 after 0b lands. STEP-4 F1 (wakes) takes version 3 and F2 (seen cursors) version 4. 0b's and 0e's implementers do not run at the same time on `src/store/`.
- Waiting script recreated in this session's scratchpad (`esa-wait <job>...`).

### 2a block (2026-10-20): needs the owner

The process allows one fix and one review after the Fable ruling; that review failed, so 2a stops here. The test files are uncommitted in the tree (fleetd/test/git/*.ts, fleetd/test/cli/project-add.test.ts, fleetd/test/helpers/git-repo.ts, the edit to fleetd/test/daemon/paths.test.ts).
- What failed (verified on git 2.53): G98's allowlist omits `receive.denyNonFastforwards`, which `git init --bare --shared=group` (DESIGN §2b's clone) always writes, so a correct runner refuses its own clone (project-add.test.ts:253-264, :284; run.test.ts:560-571). Also: the plant rows all plant before the first `git()` call, so a runner that checks the config once per git dir and caches passes (run.test.ts:541-557).
- Proposed fix (small): allow `receive.denynonfastforwards` in G98 and in both tests' allowlists; add it and `core.sharedRepository=1` to the clean-allowlist case; in the plant table run one clean command on the same env before planting, then assert the refusal.
- Gaps found with it: with `denyNonFastforwards` the owner cannot force-push to `fleet` after rewriting history (probably wanted: it protects fleet's merges; DESIGN §2b should say so); a sha256 checkout needs `extensions.objectformat` and `repositoryformatversion=1` (allow them, or `project add` refuses sha256); 2b must start branches from local refs or pass `--no-track` (`worktree add -b` from a remote-tracking ref writes `branch.<n>.*`).
- Waiting on 2a: 2b → 2c → 7a, 6a, 6c, 6d and the rest of the git path.

### Handoff (2026-10-20 12:02 -05:00)

- Branch `build/step-2` (from `build/step-1`, last commit c35fdbd). The owner said "hold" at 12:00: get a go-ahead before resuming.
- In flight when the previous session ended (their reports reached the old session, not you):
  - Claude test-writers for STEP-2-PLAN.md sub-items 0a (ESA vendoring from commit 0475dfa; real-pi smoke under `fleetd/test/integration/`), 0b (effects outbox), 0c+0d (swap row at first loading poll; delta after QA cancels the old QA pipeline), 0e (FleetPorts, artifact port), 2a (git runner, `fleet project add`), 3a (egress proxy), 8a (scheduler planner). Their files will be untracked or modified under `fleetd/test/**` (and `scripts/` untouched). Treat each as "tests written, not yet reviewed": run `git status`, map files to sub-items, and send each through test review (fresh reviewer) → commit → implementer → review → final review, per the process below. If a file looks half-written (the session ended mid-write), give it back to a fresh test-writer.
  - Local job `j-3f153c` (scaffold, 9a template and agent-type JSON): its result is in `.esa/jobs/j-3f153c/result.json`; take the files with `git checkout esa/j-3f153c -- <paths>`, clean up with the result's command, then have a Claude reviewer check them against DESIGN §4.
- Reports that arrived after the handoff (files uncommitted, not yet reviewed):
  - 0b: `fleetd/test/store/effects.test.ts` (14 tests), `fleetd/test/templates/outbox.test.ts` (18), and an edit to `fleetd/test/store/schema.test.ts` (version 2, `effects` table). Migration v2 is used and SCHEMA_V1 is left as it is. Seams: `store.effects: EffectRepo`, and every effect port method takes the row id as a trailing `key`. Pins: rows are written in the event's tx; a failed row is never retried (a re-issue is a new row); `resumeEffects` runs in id order.
  - 0c/0d: new tests in `test/router/swaps.test.ts` (14), `test/store/endpoints.test.ts` (5) and `test/templates/delta.test.ts` (3). Existing tests changed: the swaps.test.ts header (it no longer says the row is written only at the end), the first test, both failed-load tests and the two-GPU test; the endpoints.test.ts header; the post-QA delta test. Pins: `model_loaded` is nullable; `swapEnd(id, at, fill?)`; `swapDrop(id)` on a failed load (gap: this loses held/waiting); `setSwapAttempts` replaces. On restart an open row is adopted as pending. An added card cancels the open QA pipelines. Unpinned: a mid-swap first snapshot with no row; a kept-only delta after QA. Review these changed tests closely.
  - 0e: `test/ports/artifacts.test.ts`, `test/ports/fleet-ports.test.ts`, `test/store/artifacts.test.ts` (38 tests). Seams: `DiskArtifacts({store, paths})`, `artifactDir`/`artifactFile`, `new ArtifactRepo(store)` (deliberately not `store.artifacts`, since 0b edits src/store; join them at review), `FleetPorts({store, paths} & Partial<SubPorts>)`, `StoreIssues`. Pins: one row per (task, name), file first then row, mode 0600, reads never throw, no symlinks below `paths.tasks`, trailing args passed through for 0b's `key`. Watch for: `tmpDir()` called in `beforeEach` dies with the hook.
  - 8a: `test/scheduler/planner.test.ts` (54 tests; it waits on `src/scheduler/plan.ts`). Seams beyond STEP-2-PLAN §2.7, for §2.7 to gain: `ReadyItem`, `RunningItem`, `SchedInput.turn`/`maxTotal`/`loadMs`/`p95RequestMs`, and `Decision.turn` fed back each tick. Pins P1–P12 are in its header, e.g. only both-resident models run side by side, every planner hold releases the lease, and fleetd's own want is not a yield. The writer's advisor was rate-limited, so its pins have had no second look: review carefully against DESIGN §5.
  - 0a: `test/esa/vendor.test.ts` (20 tests, against a fixture ESA repo) and `test/integration/esa-smoke.int.test.ts` (3 tests with real pi, sandbox off and on, against `RouterFake`; skip without pi or bwrap). Seams: `vendor-esa.mjs --src/--dest/--commit`, with the pin in the root `package.json` `config.esa_commit` (40 hex). Pins: export to `$TMPDIR` and build there; the source is never touched (`--no-optional-locks`); a complete copy is swapped in; a warning on uncommitted changes; `esa:build` no longer builds ESA's tree. Incident: the writer accidentally ran the OLD script once. The orchestrator checked afterwards: the vendored `package.json` matches 0475dfa and ESA's tree is unchanged. The vendored `dist/` is still this morning's dirty-tree build until 0a lands.
  - 3a: `test/proxy/allowlist.test.ts` and `test/proxy/proxy.test.ts` (327 tests, waiting on `src/egress/*`). The plan says `test/egress/`; `git mv` them at review. Seams: the constructor gains `runDir`, `dial?`, `headerTimeoutMs?` (10 s) and `maxHeaderBytes?` (16 KiB); `Refusal {sandbox, host, port, reason, key, at}`; allowlist.ts exports `parseAllow`, `check()` and `isBlockedAddress`; the header timer runs on the injected clock. Pins: checks come before DNS; IP literals are refused; any blocked DNS answer refuses; only the vetted IP is dialled; refusals answer 403/400 and a 502 is not logged; each key is logged once; an existing egress dir wider than 0700 is rejected.
  - 2a: `test/git/run.test.ts` (16), `test/git/project-add.test.ts` (24), `test/cli/project-add.test.ts` (14), plus the helper `test/helpers/git-repo.ts`. Seams beyond the sketch: `gitEnv(p, {gitDir, workTree?})` and `ensureGitconfig(p)` in env.ts; `Paths.gitconfig` and `Paths.projects`. Pins: a re-add never moves the pushed branch; the account file must exist; a refusal writes nothing; the process env's GIT_*, GIT_ASKPASS and SSH_ASKPASS never reach git. Checked on git 2.53: `-c` settings don't reach a local push's receiving side. Not pinned: filter drivers, a repo's `credential.helper`, detached HEAD. Ask the reviewer to look at those.
- All seven first-group test-writers have reported; nothing of theirs is still running.
  - 9a: job j-3f153c finished (state done); collect it as described above.
- Next after that: STEP-2-PLAN.md "Orchestrator digest" (read only the digest, ≤80 lines) and STEP-4-PLAN.md's digest. Step 4's P0 (4a, L1, F1–F4) was not started.
- ESA's repo has someone else's uncommitted work: never edit it; vendor from a commit. The current vendored `dist/` was built this morning from that dirty tree; 0a replaces it.
- Waiting script: `esa-wait` (in the old session's scratchpad, not the repo); recreate it from the "Waiting on a local job" bullet below.

### Local-model assessment (the owner asked for it at the end)

Over 19 jobs: scaffold (Flash-Next) for tests, fixtures, small modules; implement (Qwen3.8-27B) for typed modules from committed tests.
- **Quality:** with failing tests and a typed stub, both models reach green on the first session, and their judgement calls are sensible and reported honestly. Review then finds about one real defect per job. These are edge cases the tests did not pin: a dropped enum value, a logger that could throw, a double fd close, a whole-home bind path, a cascade bent to fit one test. They are rarely structural. The 27B was the stronger of the two on code, and Flash-Next was fine for data and for tests.
- **What decided the outcome was the brief, not the model.** With a shared rules module, an exemplar and typed stubs (6c), three parallel jobs came back consistent. Without them (3b), each invented its own rules. Big test tables (j-0a1e38: 249 path rows) blow the ~50k context: 4 relays, 730k prompt tokens, 35 min, and it strayed out of scope. Keep each job to one small test file and 2–3 stub files.
- **Throughput:** most jobs took 2–7 min, and 3–4 concurrent jobs on the 27B's two slots finished in about 7 min of wall time.
- **MCP/ESA suggestions:**
  - A blocking `wait_jobs([ids])`, or a completion and question notification, instead of 50 s `job_status` polls, each of which costs a full orchestrator context resend.
  - A question surfaced to the caller (one went unseen and timed out).
  - Per-delegate `dep_dirs`, or `*/node_modules`, so a nested package needs no workspace.
  - `result.base` plus a "files changed" list, so a caller can take files without diffing against a moved HEAD.
  - R17–R19 above.


### Process (a successor session follows this exactly)

Per sub-item of STEP-1-PLAN.md §3: plan subagent if needed → test-writer → test review → implementer → implementation review → orchestrator's final-diff review → commit.

- **Commits:** one per scaffold or plan, one per passed review (tests, then implementation), one after the orchestrator's final review. Tests and implementation each start from a clean tree. Parallel sub-items share the checkout and touch disjoint files; the orchestrator commits each by path (`git add <paths>`), never `git add -A` or `git commit -a` (other writers share the tree).
- **Try:** one fix plus one review. Tests and implementation each get 3 tries. After the 3rd failed review, a Fable subagent (`model: fable`) judges and proposes a fix; then exactly one more fix and review. If it still fails, that is a block: record every detail here and stop for the owner.
- **Final review:** the orchestrator may send back once (one fix plus one normal review). If that review fails, the item continues on its implementation try budget (3 tries, then Fable). Comment/doc cleanup and one-line fixes the orchestrator does itself.
- **Reviewers** are fresh subagents that did not write the code.
- **Local models** (ESA MCP): swaps allowed freely. `scaffold` = Flash-Next, faster, more context, one slot, ~21 s load. `implement` = Qwen3.8-27B, slightly stronger at code, two slots, ~7 s load. Jobs start from a commit: commit first. Review `esa/<job>` with `git diff`, then run the result's cleanup command. Who does each sub-item: STEP-1-PLAN.md §5.
- **A local fix to uncommitted work:** snapshot the files onto a throwaway branch without touching the build branch or the index (`GIT_INDEX_FILE=<tmp> git read-tree HEAD && git add <paths> && git commit-tree $(git write-tree) -p HEAD` → `git branch -f wip/<item>`), delegate with `base: wip/<item>`, take the files back with `git checkout esa/<job> -- <paths>`, then delete both branches.
- **Waiting on a local job:** a background loop on `~/.local/state/external-subagents/jobs/<job>/job.json`'s `state` that returns on done/failed/cancelled or on `waiting_input` (then answer with `reply_job`), not `job_status` polling.
- **Fanning out to local jobs:** have a Claude agent write the shared rules module, one or two exemplars and typed stubs first, then give each job 2–3 stub files and tell it to use the shared module. Without that (3b), each job invented its own rules.
- **Briefs** give DESIGN.md §0 as vocabulary; no re-litigating DESIGN.md. A design gap becomes a proposed doc change listed below, and building continues.
- Owner updates: at most 40 words each. Do not use the `wrap_up` tool.

### Tooling

As built: STEP-1-PLAN.md §1 ("As built" bullet). Install from the repo root: `npm --prefix ../external-subagents run build`, then `npm install`. Run fleetd's tests from `fleetd/` with `npm test`, type-check with `npm run check`.

### Try counters

| Sub-item | Phase | Tries used | Notes |
|---|---|---|---|
| 1a | **done** (a7a0cd0) | tests 1, impl 1 | logger could throw; double close; fixed |
| 1b | **done** (0219300; final review: no changes) | tests 1, impl 1 | chmodded socket dirs it didn't create, fixed |
| 2a | **done** (52c8a72; final review: shared ThinkingLevel, exact drift check) | tests 1, impl 1 | home_binds accepted whole-home paths, fixed |
| 7a | **done** (f68ca31; final review: no changes, a gate note for 7b) | tests 1, impl 1 | endless stdin hung; malformed key could leak via a header error; fixed |
| 3b | **done** (36c85c3; final review: no changes) | tests 1, impl 1 | check-then-write outside tx; inconsistent unknown-id handling; fixed |
| 4b | **done** (ca71bb4; final review: cancel in one tx) | tests 0, impl 0 | |
| 2b | **done** (663579e) | tests 1, impl 2 | symlink leak; last-good templates not re-validated; both fixed |
| 4b | **done** (tests 3 fixes + a Fable ruling; impl 0; final send-back: generation guard, refused re-attach stops polling, interval floor; orchestrator: establish takes the caller's generation) | tests 4, impl 1 | open: a poll's 410 re-attach landing after session.end isn't detached (fleetd's liveness reaps it); 4c registers its tools before the attach |
| 4a | **done** (6caa136; final review: real order regression test) | tests 1, impl 1 | order-dependent cascade; a test contradicted its header (ruled for the header) |
| 5a | **done** (34bc1ed) | tests 1; bash impl 2 (+ a data-flow ruling); evaluator impl 1 | tests: arithmetic bypass, grey key laundering, open `fleet_*`; bash: here-doc continuation, `time`, NUL, quoted subscripts; evaluator: `@`/`~`/`file://` paths, malformed search paths, glued git options, unparsable skipping grey |
| 4c | **done** (5e485b2; final review: last-gate only on an open pipeline) | tests 1, impl 1 | card cancel left its spec running; async effect seam for 4d |
| 4d | tests passed (f3c6742, try 3); implementing | tests 2 | eight gaps vs DESIGN §4; then a failed dep must escalate, not cancel |
| 6c | **done** (117e820) | tests 1, impl 1 | acting identity untested; deps ownership; rulings: cancel/retry/answer permissions, status 24 h window |
| wiring + e2e | **done** (620ea78; final review: socket path length check) | tests 1, impl 1 | setup failure could hang the test; router-config edits silently ignored (now a restart warning) |
| 6b | **done** (a8c89dc) | tests 1, impl 1 | 404 drain, idle connections; ruling: attachment bound to its uid (G9) |
| 7b | **done** (1be38a7; final review: auth cleared only by the read kind that raised it) | tests 1, impl 1 | prototype keys, hostile body, stale config error |
| 5c | **done** (fcb3715) | tests 1, impl 1 | non-atomic settle; approvals repo untested; ruling: replacements keyed by attempt |
| 5b | **done** (013e892; final review: missing artifact dir, trailing slash) | tests 1, impl 0 | |
| 3a | **done** (3dc08ef; final review: no changes) | tests 1, impl 1 | `asks.scope` missed `type`, fixed |
| 6a | **done** (e749d3c; final review: no changes) | impl 2 | addon truncated non-integer fds, fixed |
| 7b | fixtures committed (22cdb24) | — | scaffold |
| **Step 2** | | | |
| 0a | **done** (vendored 0475dfa; final review: stale-sibling recovery, GIT_* env, no dead signal handlers). Open: the reviewer's 4 [should] test items (node_modules fixture, fresh TMPDIR per run, smoke first-tools request, mode-000 contract) | tests 1, impl 0 | atomic swap untested; EXDEV across mounts; ruling: VENDORED `dirty` = the copy, plus `source_dirty` |
| 0b | **done** (tests 3 tries + a Fable ruling; impl 0; joined 0e: store.artifacts, key on Ports, raise dedupe) | tests 3, impl 0 | store.test.ts pinned v1; settle/follow-up tx; ruling: `tries` = times issued; raiseIssue dedupe on `key` joins after 0b (needs v2's column) |
| 0c/0d | 0c **done**; 0d **done** (impl 0; final review: only children spawned past the card join are cancelled) (impl 3 tries: midSwap, restart adoption, tx; outage = a missed /status poll via `missedPoll()`, not stored state); 0d waits for 0b (both edit src/templates) | tests 1 | ruling: a failed load ends its row (model_loaded null), never deleted (overturns 7b); adopted rows give no EWMA sample; a kept-only delta after QA keeps the QA pipeline |
| 0e | **done** (final review: write-side size cap, tasks dir 0750 whatever the umask) | tests 1, impl 1 | FIFO artifact could hang fleetd (O_NONBLOCK); no size cap; join with 0b: `store.artifacts`, `key?` on Ports, StoreIssues dedupe on key | ruling: artifact files 0640, dirs 0750 (DESIGN §2b: only secrets 0600) |
| 2a | **BLOCKED for the owner** (tests: 3 tries, a Fable ruling (G98), the final fix, and a failed final review; see "2a block" below) | tests 4 | `~/.netrc` and `~/.config/git/ignore` leaked via inherited HOME; repo `credential.helper`; ruling: no-flag default is `fleet`'s home, refuse without a `fleet` user |
| 3a | **done** (impl 1 fix: key cap, timers, Teredo, dial fallback; final send-back: live-tunnel cap, in-flight DNS slots) | tests 1, impl 1 | ruling: also block NAT64, 6to4, 198.18/15, 192.0.0/24, fec0::/10 |
| 8a | **done** (tests 2 fixes; impl 3 tries + a Fable ruling, R1–R10 in helpers.ts; fuzzed 500k inputs) | tests 2, impl 4 | STEP-2-PLAN §2.7 is stale: `by: number|null`, `kind`, the extra SchedInput fields | current model = in-flight, else resident with ready work; loadMs tie-break; split by rule |
| 9a | **done** (data passed re-review; two test nits by the orchestrator) | data 1 | spec routing didn't fit planJoinRelease; qa ran build and ci; fact-gatherer lacked Write |
| 4a | **done** (tests 4201f6f; impl passed review; final review: attempt validated, author, test name) | tests 0, impl 0 | |
| F4 | **done** (final review: an issue whose account is no longer configured is refused) | tests 1, impl 0 | |
| 1d | **done** (local j-65001a; final review: unsubscribe on close, listener throws kept from ESA) | tests 0, impl 0 | |
| 1a | **done** (local j-6ddef6 config, j-ebf596 monitor; impl 1 fix: router reports never clear auth, polled auth re-arms the job set, key gate resets it; final: a job auth report yields to the key gate) | tests 0, impl 1 | open: a read in flight before an auth report can count toward clearing it |
| 1b | **done** (local j-c9899d; impl 1 fix by the orchestrator: strict schemas, non-empty text, own-property lookups) | tests 0, impl 1 | empty `citations: []` is left to the gate's validator |
| 3b | **done** (tests 1 fix; impl 0; final send-back: strict tail check, realpath'd binds, --new-session; orchestrator: a ro/rw source covering home throws) | tests 1, impl 1 | open: bwrap re-follows symlinks at mount (TOCTOU; `--bind-fd` would close it) for paths a worker can write; a home bind reached through a symlink mounts at its target |
| F2 | **done** (tests 2 fixes; local j-66a1af, impl 0) | tests 2, impl 0 | open: each pull scans issue_events past the events cursor, which moves only when an item is returned (fine at household scale; move it to MAX(id) when `more` is false if it matters) |
| F1 | **done** (impl 0; final send-back: PK-range poll query, IssueRepo.appendEvent, one-row wake_floor) | tests 0, impl 1 | |
| L1 | **done** (local j-8e556c, j-9a68c7; impl 1 fix: schemas matched to fleetd's zod, safe integers) | tests 1, impl 1 | the mod refuses `rounds.__proto__`, which zod strips (harmless) | digest dropped the oldest wakes; porcelain fixtures not real; `-z`; tag named main |

### Local-model log (the owner wants an assessment at the end: output quality given the brief, MCP tool-design suggestions)

Ignore j-7c68d7's speed: the GPU was shared with another 100k+ session at the time.

| Job | Profile | Work | Time | Outcome | Defects found by review; whose fault |
|---|---|---|---|---|---|
| j-7c68d7 | scaffold | 3a tests (202 lines) | ~6 min (shared GPU) | success; failed review try 1 | Matchers loose: any error passed a CHECK test (model). `pipelines.root` FK untested (brief named only `tasks.root`). |
| j-7fd4cd | scaffold | 7b `/status` fixtures (6 files) | ~1.5 min | success | None. It flagged the invented fields (`footprint`, `lease_queue`) itself. |
| j-698a3a | scaffold | 3a schema DDL (408 lines) | ~3 min | success; failed review try 1 | `asks.scope` dropped `type` against §2.3's explicit list (model misread). Judgement calls were sound. |
| j-1de104 | scaffold | 1a utils (57 lines) | ~2 min | success; failed review try 1 | Logger could throw; double fd close on a failed close. The brief didn't ask for either, so mostly a brief gap. |
| j-ac44b1 | implement | 2a types + zod schemas (438 lines) | ~7 min, 2 sessions (relayed) | success, 110/110; failed review try 1 | `home_binds` accepted `~/`, `.` (whole home): model, a security edge the tests didn't pin. Type drift check one-directional. |
| j-e40fd4 | implement | 2a fix (from a temp `wip/` commit) | ~3 min | success; passed review | Drift check still missed optional-only fields (fixed in final review). |
| j-6e3a2a | implement | 5b citations (168 lines) | ~4.5 min, ran alongside j-e40fd4 (2 slots) | success, 24/24; passed review first time | Edge cases only (missing artifact dir threw; trailing slash), fixed in final review. |
| j-f165eb, j-af0e55, j-83bece, j-2936b8 | implement | 3b: 11 repos from typed stubs, 2–3 files per job, 4 jobs at once on 2 slots | ~7 min wall for all four | all success, 1 session each; 105/105 store tests on merge; failed review try 1 | Check-then-write outside tx in 5 methods; unknown-id handling differed per job (no shared rule in the brief: brief gap). Fixed by one Claude pass. |
| j-9b05c7 | implement | 4b state machine + setState wiring | ~2.5 min | success, 268/268; passed review first time | Only a nit (cancel not in one tx). |
| j-3713f6 | implement | 4a validate + registry (292 lines) | ~13 min, 2 sessions | success, 64/64; failed review try 1 | Cascade exemption shaped to pass one test that contradicted its own header (test-fitting): model + test. |
| j-4bf044 | implement | 4a cascade fix from `wip/` | ~2 min | success; passed review | Its new order test didn't exercise the bug (orchestrator added one that does). |
| j-0a1e38 | implement | 5a classify + paths (2 files, 317 tests incl. a 249-row path table) | ~35 min, 4 sessions, 730k prompt tokens | success by its own report; asked a question that went unseen (900 s timeout), then wrote evaluate.ts and keys.ts beyond scope (its base predated keys.ts); only classify.ts and paths.ts kept | The test tables are too big for a 50k context: relays re-read them. Keep local jobs to one small test file. |
| j-6d9cb8, j-aae0ed, j-fd4cc2 | implement | 6c: 8 handlers from typed stubs, beside a Claude-written common.ts + 2 exemplars | ~6 min wall, 3 jobs at once, 1 session each | all success; 344/344 socket tests on merge; failed review try 1 | Raw SQL in two handlers and an inlined state set (model); the deps-ownership gap was in the Claude-written exemplar. With a shared rules module, the three jobs were consistent. |

MCP / ESA notes so far:
- `job_status` long-polls only 50 s. Every poll costs the orchestrator a full context resend. Waiting with a background shell loop on `<cwd>/.esa/jobs/<job>/result.json` works and costs nothing until it fires. A blocking `wait_jobs([ids])`, or a completion notification, would avoid the workaround.
- The sandbox binds only the main checkout's root `node_modules` (`sandbox.dep_dirs` is user-config only), so a nested package needs the workspace layout. Per-delegate `dep_dirs`, or matching `*/node_modules`, would remove that constraint.
- A job's question (state `waiting_input`) is invisible to a `result.json` watcher, so it times out. Fixed on this side with a watcher on `job.json`'s `state` (`~/.local/state/external-subagents/jobs/<job>/job.json`) that also wakes on `waiting_input`. The watcher should also wake on `waiting_input` (watch `job_status`'s state, or ESA could drop a `question.json` beside `result.json`); an MCP notification would be better still.
- The result's `base` is the job's start commit. Diffing the branch against a later HEAD shows unrelated deletions, so take files with `git checkout esa/<job> -- <paths>`.

### Proposed design-doc changes

STEP-1-PLAN.md §7, G1–G31 (building on the proposed defaults). G31 is the config defaults no doc gives (aged-ask threshold, retention, parcel caps, n-gram loop settings, ...).

From step 2's test reviews (2026-10-20; numbered after STEP-4-PLAN's G72):
- G73 (0c, overturns 7b): a failed model load ends its swap row with `model_loaded` null instead of leaving no row, so the scheduler's held/waiting record of the load survives.
- G74 (0c): on restart the pre-swap set is rebuilt from `model_left` alone; on a GPU with two models a co-resident model can read as new. Accepted loss.
- G75 (3a): refused egress is persisted by the daemon as JSONL under `<state>/egress/` (3a only exposes a `log` callback); built in 9b.
- G76 (2a): no `filter.*`, `diff.*.textconv` or `merge.*.driver` key ever enters a clone's config; LFS repos show workers pointer files (gap).
- G77 (2a, amends G42): `fleet project add`'s no-flag defaults resolve the `fleet` user's home, never the invoker's; without a `fleet` user it refuses.
- G78 (8a): `ModelView` has no field for where a model may be resident, so a swap conservatively holds work on every other model (including another GPU's).
- G79 (9a): `bash_prefixes` for reviewer and qa-runner come from the project's test commands, not fixed npm/node lists; and a local type's `write` cannot yet be confined to its artifact dir.
- G80 (0e): `cards` and `cards[]` share one file; `result` lists one artifact per file.
- G81 (9a): QA re-entry inputs. `planJoinRelease` appends `decompose` with no fields, and `resolveInputs` searches only the spec root's tasks, so the kept defects never reach the card-writer. Proposed: the append carries `notes.qa: [{ qa_root, defects_task, summary_task }]`, the launcher copies and cites those artifacts, decompose also gets the existing cards, and on a QA round the card-writer outputs only new cards. Needed before 9b's exit run.
- G82 (9a, records a forced ruling): triage lives in the `qa` template, not back in the spec (DESIGN §4 and STEP-2-PLAN say the spec); routing forces it. "Flaky → one QA re-run" is not expressible yet; the merge report reads `triage-summary` from the qa child pipelines.
- G83 (9a, for 6d): on a `land: build` project, `external:ci` answers ok citing `build-ref`; land writes a one-item `qa-runs[]`.
- G84 (4a): the agent role's `attempt` userConfig is a number (DESIGN §11a's launch line), not STEP-4-PLAN §2.1's string.
- G85 (4a): `register.ts` owns the module graph's only `on('session.start')` (validate refuses two even on exclusive branches) and calls the role's start function; `client/index.ts` fans out to 4b–4g. STEP-4-PLAN §1 should say so.
- G86 (4a): `attempt` 0 means "not an attempt" (haiku and judge launches).
- G87 (L1): a digest over the 8 KiB cap defers its newest wakes, unacked, to the next turn ("and N more to follow"); refines G67.
- G88 (L1, for F1): STEP-4-PLAN §2.2's `ff` wake kind conflicts with DESIGN §0 (a wake is one digest turn); rename it in the `poll_wakes` reply (e.g. `ff_requests`).
- STEP-4-PLAN §1/L1/4h say `test/lib/`; the tests are at `test/mod-lib/` (ruling above). 4c maps `fleet_cancel`/`fleet_retry {id}` onto fleetd's `{task}`.
- G89 (4a): the engine reads a stored role outside `userConfig.role`'s options as the default (client), so a misspelled role on fleetd's agent launch line runs as a client. STEP-4-PLAN's "refused at load" holds only for direct calls; fleetd's launcher must build the line from a constant.
- G90 (0a): `npm test`'s glob also runs `test/integration/*.int.test.ts` (real pi); exclude it and add `test:int`.
- Ruling (L1 review, for 4f): push with the full refspec `refs/heads/<t>:refs/heads/<t>` (a tag named like the branch makes `git push fleet <t>` ambiguous); the fast-forward uses `refs/remotes/fleet/<t>` in `merge --ff-only`, `update-ref` and `merge-base` (a local branch `fleet/<t>` would shadow it), and runs status and merge with `-C <worktreeFor path>`.
- G94 (1d): fleetd requires a router with leases; in advisory mode no `granted` is emitted, so `leaseHeldSince` stays null and P8's quantum never accrues.
- Plan amendment (1d review): 1c's `test/integration/esa-backend.int.test.ts` covers the real lease chain with the vendored ESA fake router (`queueLeaseFor`, `revokeLease`; call `keeper.renewOnce()` directly), including the holder label `fleetd/shared:<model>` that P10 relies on.
- G91 (1b, accepted): the result tools are per task: `fleet_handoff` requires `review` for a `check` task, so pi refuses a bad handoff inside the worker's turn; routing.ts:75 stays as a backstop. Rider: for an Anthropic `check` task (no schema gate) the policy gate denies a `done` handoff without `review`.
- G93 (1b, rejected): job dirs stay `<esa>/jobs/<task>-<attemptN>` (X5); safe beside ESA's own `j-*` dirs.
- G95 (1b review): routing.ts:76 acts on `review: 'changes'` from a task of any fn, but DESIGN §10 says it is ignored elsewhere: guard on `fn === 'check'`. Also, the engine's `NodeEvent` handoff has no `next_steps`.
- STEP-2-PLAN §2.2/§3 1b are stale: `resultTools({review})` replaces the `RESULT_TOOLS` constant; `buildDelegate`'s input adds `profiles`, `prompt`, `skills`. §2.2's LeasePool sketch gains `wanted()`, `waiting()`, `facts()`, `granted`/`released` and the `{esa, clock}` constructor.
- G96 (1a review, for 1c): a `router` ending while the polls stay good (a model crash-looping behind a healthy /router) causes replacements that use no attempt, each followed by a 15 s down blip; cap repeated router endings per attempt while the monitor is up.
- Ruling (1a): ESA caches the router key on its first good read, so a wrong key persists until fleetd restarts; the auth issue text says `fleet router-key set` then restart fleetd (as DESIGN §8's rotation). No `router-key set` signal.
- G97 (0b review, for the owner): `raiseIssue` swallows store errors (0e's pin "logged, not thrown"), so the outbox marks a failed raise 'done' and the issue is lost. Proposed: rethrow, so a failed raise settles 'failed' and escalates.
- For 5a (0b review): the `deliver-answer` op has no question id and the answer's own tx closes the question, so §2.4's "check the question is still open" can't detect a duplicate; 5a dedupes on `key`.
- G98 (2a, amends G43; Fable ruling after three failed reviews): a `-c` denylist cannot hold (no env skips `$GIT_DIR/config`; per-protocol keys beat `-c protocol.allow=never`; `safe.directory` is void with one uid). Before every command fleetd's `git()` runs `git config --show-origin --list -z` and refuses any entry not from the command line, `<state>/gitconfig` or the repo's common `config`, and any key outside what fleetd writes (`core.{repositoryformatversion,filemode,bare,logallrefupdates,sharedrepository,ignorecase,symlinks,precomposeunicode}`, `remote.<n>.{url,fetch,pushurl}` with an https GitHub or absolute-path url). The `-c` set (hooksPath, fsmonitor, protocol allow-list, submodule settings) stays as depth. `project add` never runs `git()` on the owner's checkout: the clone fetches from the checkout path.
- For 2b/2c (2a review and Fable probe, git 2.53): under the full `-c` set only `add -A` on an already-tracked gitlink whose nested tree changed runs the nested repo's `filter.*.clean` (status/diff/commit/write-tree do not). The gate lists gitlinks (`ls-files -s` mode 160000) and untracked dirs containing `.git` before `add -A`, excludes or `rm --cached`s them, and records a policy violation.
- STEP-4-PLAN §2.2 is stale for 4b: `call($, options, name, body?)` (options passed in; module variables are lost on reload), never rejects; mod-side codes `unconfigured`, `unreachable`, `bad_response`; fleetd's codes pass through. Rulings: a reload clears a 426 stop; a reload reuses a live attachment for the same session id; recovery clears the status line; concurrent 410s share one re-attach.
- Local jobs on `mod/` (L1): the engine-laid `mod/.claude-plugin/types/` is gitignored, so a job's worktree lacks it and the job invents stand-in types to run `tsc -p mod`; take only the `.ts` files and type-check in the main checkout.
- G99 (F2 review): no plan item raises the completion issue (DESIGN §9: spec merged; a task or pipeline done, failed or cancelled), so `unseen` returns no completions until one does; producers import `UNSEEN_EVENT_KINDS`. Assign to step 2's close path (9b) and 8b.
- G100 (F2 review, amends G66): a deferred digest wake is not "kept for fleet_unseen" (F2 reads only issue_events and parcels); digest acks and issue-chat delivery don't move the unseen cursor, so `unseen` may repeat news already delivered.
- Rulings (F2): `unseen` returns at most 100 items (id order per source, merged by `at`, `{ items, more }`); only the newest unseen wait per issue; items carry the issue title.
- G101 (F2 review): the mod's `status.unseen` (STEP-4-PLAN:116, the band) has no source: fleetd's `StatusRes` has no unseen count, and calling `unseen` moves the cursor. Proposed: `status` returns `unseen` from `SeenRepo.peek(account)` (capped at 100) plus `more`. STEP-4-PLAN:136's unseen reply also needs `title` and `more`.
- Ruling (3b review): `paths.egressRun` is the egress proxy's socket dir, never inside socketDir or configDir; `egress` stays the refused-log dir (G75).
- G102 (F1): digests never go to issue chats (narrows DESIGN §2's "anywhere"; §9 gives issue chats their own socket news); the plain renderer tells only changes into done, failed, dep-failed, cancelled, needs-input, needs-approval, escalated (narrows G65); acks are by account and idempotent; one wake cursor per (account, project), an unacked wake resent and holding its key; `ff_done` appends to the merge's issue without reopening it.
- G103 (F1, for 5a): the issue-chat `poll_wakes` fallback (DESIGN §9) is 5a's ("delivery into a chat"); it adds a third reply key, absent when empty.
- For 4e/4f (F1 review): L1's `Wake` type still has a `kind: 'ff'` variant (mod/hooks/lib/digest.ts, test/mod-lib/digest.test.ts): retype it as the digest shape only (G88). STEP-4-PLAN §2.2 sends `ff_done: {wake, …}` but F1's strict schema takes `{id, outcome, head?}`. 4b's fake fleetd answers `{ wakes: [] }` to every poll and validates no body: give it a copy of F1's strict schema, resends and `ff_requests`, checked by the sync test.
- G104 (F3 review, for the owner): the socket's 1 MiB `MAX_BODY_BYTES` (protocol.ts:21) can't carry a file over ~760 KiB, so DESIGN §3's 50/100 MiB parcel caps are unreachable. Proposed: a staged chunk upload (≤512 KiB per call; `parcel_send` names the staged ids), keeping the body cap and the 30 s fetch limit.
- G105 (F3): at most one git item per parcel (narrows DESIGN's "git items"); `.git` is refused as an item name; imported files go under `parcel-<id>/`; import resolves the `parcel:<id>` arrival issue; import fetches with `transfer.fsckObjects=true` and a 60 s git timeout. Proposed for later: `parcel_read { parcel, item }` to show a file's contents without importing.
- For the owner (4b review, for step 6's band): an attach refused by fleetd (403/400) leaves connection 'ok' and attachment null, so the band can't show it; proposed: a 'refused' connection state in the $.state contract.
- Open for 4b's tests: register.test.ts answers no `http.fetch`; once 4b attaches, its tests must answer a minimal attach reply.
- Ruling (4a): node:test files never live under `mod/` (`claude plugin test mod` loads every `*.test.ts` there); L1's tests are at the repo root under `test/mod-lib/`.
