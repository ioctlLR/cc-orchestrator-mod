# Build status

## For humans

What changed: 2026-10-20 11:31 -05:00. Step 1 (fleetd core) is built and committed on `build/step-1`: 2360 tests pass and the type check is clean. Only 7c, the live router check, is left, and it needs your router key.
Human section checked: 2026-10-20 11:31 -05:00

**Read this first**

- Step 1 is done: config, store, templates and routing, the policy evaluator and gate, the socket with the peer allowlist, router monitors, and the daemon wiring with an end-to-end test.
- Blocked: nothing. Next: the parts of steps 0, 2 and 4 that need nothing from you.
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

### Your queue (from BUILD-PLAN.md, not on the build path until you act)

| What | Unblocks |
|---|---|
| Router key: add a `client` key named `fleetd` to llama-router's `api_keys_file`, then in `fleetd/` run `node --import tsx src/cli/fleet.ts router-key set` (it prompts with echo off, so the key stays out of shell history) and `FLEET_LIVE_ROUTER=1 npm run test:live` (read-only: no model load or swap) | step 1 item 7c, the live `/status` check; I record the result in SPIKE.md and DESIGN §13 |
| `claude setup-token` | step 0 A-S checks, step 2 Anthropic half |
| Create the `fleet` user | bare-clone checks, step 7 |
| Issue-chat checks that need the app or your phone (N-S5 to N-S9) | N-P6, N-P5, step 5a |

<!-- agents: read the whole file. Humans can stop here. -->

## Agent detail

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
