# Build status

## For humans

What changed: 2026-10-20 (evening). 2a's tests committed; 2a's implementation blocked again on a design question for you (G133); step 4's 4c–4g tests committed and 4d, 4e, 4g built (4c, 4f in review).
Human section checked: 2026-10-20 18:15 -05:00

**Read this first**

- Done today: step 2's 0a–0e, 1a, 1b, 1d, 3a, 3b, 8a, 9a; step 4's 4a, 4b, L1, F1–F4. Every one went through test review, implementation review and a final review.
- **Needs you: 2a is blocked** (the git runner and `fleet project add`). Its tests are committed; its implementation passes every test but failed its last allowed review. Every failure has been one kind: `fleet project add` runs git as you inside `fleet`'s own folder, which `fleet` can rig; code can check for that, never fully prevent it (G133). **Question:** should the clone steps run as `fleet` instead (you would only push), or do you accept the checks and allow one more fix? Detail under "2a block". Also for you: G106 (fleet tools' failures as plain results), G124, G127, G129, G134. Most of step 2's remaining work (2b, 2c, 1c, 5a, 5b, 6a–6d, 7a–7c, 8b, 9b) waits on it.
- Security fixes found in review worth knowing: a FIFO artifact could hang fleetd; the egress proxy's refused log was unbounded; a symlinked sandbox bind could expose the host root (fixed in fleetd; ESA has the same gap, ask R21 below); repo git config could run code (G98).
- Proposals G73–G105 are under "Proposed design-doc changes" (agent detail). You ruled on the ones flagged for you (table below); the rest follow their proposals.
- Where DESIGN.md is silent, the build follows STEP-1-PLAN.md §7's proposals (G1–G35) and the rulings recorded here.

### Your rulings (2026-10-20 18:15 -05:00)

| Item | Ruling |
|---|---|
| 2a allowlist (G98) | Allow `receive.denynonfastforwards` only as `true` and `core.sharedrepository` only as `1`; any other value is refused |
| Force-push to `fleet` | Keep git's protection: nobody force-pushes to `fleet`; rewritten history goes on a new branch (now in DESIGN §2b) |
| sha256 repos | Allowed: `extensions.objectformat` only as sha1 or sha256, `core.repositoryformatversion` only as 0 or 1, no other `extensions.*` key |
| G73 | Confirmed: a failed model load ends its swap record, keeping who was held |
| G97 | A failed issue raise escalates instead of being lost |
| G101 | `status` returns an unseen count without marking anything seen |
| G104 | Big parcels go up in chunks (built later) |
| Bundle bomb | Parcel import gets a disk cap |
| 4b refused attach | The band gets a "refused" state (step 6) |
| The six rulings below | Confirmed |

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
| 2 | on `build/step-2`: 0a–0e, 1a, 1b, 1d, 3a, 3b, 8a, 9a done; 2a's tests committed, its implementation **blocked on your G133 answer** (uncommitted in the tree, all tests green); the rest waits on 2a or on item 4's setup-token |
| 4 | on `build/step-2`: 4a–4g, L1, F1–F4 done (the mod suite 359/359); next: 4f's end-to-end test (waits on 2a), then 4h, the exit |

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

### 2a block (2026-10-20): ruled by the owner at 18:15, resume it

The process allowed one fix and one review after the Fable ruling; that review failed, so 2a stopped for the owner. The test files are uncommitted in the tree (fleetd/test/git/*.ts, fleetd/test/cli/project-add.test.ts, fleetd/test/helpers/git-repo.ts, the edit to fleetd/test/daemon/paths.test.ts).
- What failed (verified on git 2.53, re-verified 18:15): G98's allowlist omitted `receive.denyNonFastforwards`, which `git init --bare --shared=group` (DESIGN §2b's clone) always writes beside `core.sharedrepository=1`, so a correct runner refuses its own clone (project-add.test.ts:253-264, :284; run.test.ts:560-571). Also: the plant rows all plant before the first `git()` call, so a runner that checks the config once per git dir and caches passes (run.test.ts:541-557).
- Fix to apply (the rulings are in G98 and the human table): both tests' allowlists take the value-pinned keys; the clean-allowlist case adds `receive.denynonfastforwards=true` and `core.sharedrepository=1`; add refusal rows for `receive.denynonfastforwards=false`, `core.sharedrepository=0`, `extensions.worktreeconfig=true` and `extensions.objectformat=sha512`; add a sha256 clone case (`git init --object-format=sha256` writes `extensions.objectformat=sha256` and `core.repositoryformatversion=1`) that `project add` accepts; in the plant table run one clean command on the same env before planting, then assert the refusal. Pinned values compare the literal fleetd wrote (`git config --list` shows the stored spelling, e.g. `yes` for a hand-written true, which is refused).
- How it resumes: the owner's ruling resets 2a's budget to one fix plus one review of the tests (the try counter row says so), then the normal implementer path.
- **Post-ruling try (2026-10-20, this session): fix applied, review FAILED on one item; budget spent, stopped again.** Everything in "Fix to apply" was applied and confirmed by the reviewer (plus a `yes`-spelling row, a force-push refusal in project-add.test.ts, and a "shared bare clone as git init writes it, sha1 and sha256" case in run.test.ts, all kept). The one [must-fix]: no row catches a runner that allows every `extensions.*` key, because the worktreeconfig row also plants `config.worktree`, which the origin check refuses on its own. Proposed fix (one row, no control): plant `extensions.worktreeConfig=true` alone, key `/extensions\.worktreeconfig/i` (verified: plain `update-ref` then exits 0 and the listing shows only that key). Needs a go-ahead to spend one more fix plus review.
- **Owner's go-ahead (relayed by the main session, 2026-10-20): "Yes, go ahead"**, for this one fix plus one review only. The row is added (run.test.ts, after the worktreeconfig row). **Its review PASSED** (the reviewer ran the file against a correct G98 runner, 39/39, and four lax ones, each caught); tests committed. Implementer next.
- **Implementation BLOCKED again (2026-10-20, later): the review after the Fable ruling failed, so 2a stops for the owner.** Implementation reviews: 1 (owner-run git read fleet's `<state>/gitconfig`), 2 (the undo's `rm -r` followed a swapped symlink), 3 (a symlinked `<projects>`/`<state>`/`<config>/projects` followed; a planted gitProxy between listing and fetch ran as the owner), then Fable's patch (component-wise symlink refusal, fd-verified writes, post-fetch re-checks, depth `-c`s, signal forwarding; its probes all pass), then the last review failed on: [must-fix] plants `fleet` makes inside an **existing** clone are followed by the owner's git with no race (probe `scratchpad/review-2a-impl4/static.mts`): a `commondir` file pointing at another bare repo of the owner's (the fetch writes refs and objects there, and the config check accepts that repo's config as "the repo's"), or `refs/heads` or `objects` as symlinks; fleet can set this up by creating `<projects>/<key>` before the first add, or by deleting the branch so a re-add fetches. Reviewer's proposed fix: before keeping a clone, refuse one with a `commondir` file or any symlink in an lstat walk of the clone. [should]s: a signal exits 128+n at once with no "stopped part way" message and may leave an atomicWrite temp file (fleet.ts:265-269); `ensureGitconfig` writes before `wrote` is set (project-add.ts:377), so a later failure reads as "wrote nothing"; `<config>/projects/**` is created 0750/0640 with the owner's group and no setgid (extends G129). Every finding is the G133 class: owner-run git inside a tree `fleet` controls. The uncommitted implementation (fleetd/src/git/{run,env,project-add}.ts, src/util/real-path.ts, src/daemon/{paths,args}.ts, src/cli/fleet.ts) passes 91/91 and the full suite. **Needs the owner:** answer G133 (run the clone steps as `fleet`, which makes this finding moot, or accept owner-run steps and allow one more fix: the commondir/symlink-walk refusal above).
- Still open for 2b: start branches from local refs or pass `--no-track` (`worktree add -b` from a remote-tracking ref writes `branch.<n>.*`, outside the allowlist).
- Waiting on 2a: 2b → 2c → 7a, 6a, 6c, 6d and the rest of the git path.

### Handoff (2026-10-20 14:25 -05:00): read this first

- Branch `build/step-2`. The owner asked for this handoff at ~70% context. Get the owner's go-ahead before resuming.
- Process as below, unchanged. Worked well: a shared reviewer brief and writer briefs in the scratchpad (recreate: test review = "fresh reviewer, read-only, VERDICT line, [must-fix]/[should]/[gap→G-item], ≤350 words"); routing review findings back to the same writer/fixer with SendMessage (it keeps context); the orchestrator applies one-line final-review fixes itself.
- Lessons: arm a separate `esa-wait` per local job (a watcher on two jobs exits on the first, and the other's finish goes unnoticed); never `git add <dir>` where another item has uncommitted edits (4b's commit swept in F3's fake-fleetd edit); local jobs on `mod/` lack the gitignored engine types, so take only their `.ts` files; run the full fleetd suite now and then (`cd fleetd && npm test`): the only failures should be items in flight.
- State at handoff:
  - Done (committed): see Try counters.
  - **2a ruled at 18:15, resume it** (see "2a block"): its test files are uncommitted in the tree, plus the 2a edit in `fleetd/test/daemon/paths.test.ts` (3 failing pins until 2a's src exists). Apply the fix there, review, then commit.
  - **F3**: done (see Try counters); the four parcel calls answer 404 until main.ts wires them with 2a's git runner. (Old note, superseded:) `fleetd/src/socket/handlers/parcels.ts` comes from local job j-9cd604 (asked a question about protocol.ts; answered "the orchestrator wires it"); `parcel-import.ts` and the wiring (the four parcel names removed from LATER_CALLS, `listed` in protocol.test.ts, the fake fleetd; unwired calls answer 404 until main.ts wires them after 2a) come from a Claude implementer that was still running. If either hasn't landed: collect j-9cd604 with `git checkout esa/j-9cd604 -- fleetd/src/socket/handlers/parcels.ts` and its cleanup command, then run `fleetd/test/socket/parcel*.test.ts`; write parcel-import.ts and the wiring per the test header if missing; then implementation review → final review → commit.
  - Next, unblocked by nothing from the owner: step 4's 4c, 4d, 4e, 4g test-writers (4f's unit tests too; its end-to-end waits on 2a). A writer brief for mod items was in the old scratchpad: "read STEP-4-PLAN + BUILD-STATUS rulings; use plugin-authoring; reuse client/socket.ts call() and fixtures/fake-fleetd.ts; one test file each under mod/hooks/client/; claude plugin test mod". 4c registers its tools before the attach (4b review). 4e must retype L1's `Wake` (G88) and extend the fake's poll_wakes (F1 review note). Also the step-0 checks that need nothing (STEP-2-PLAN digest).
  - Blocked on 2a: 2b → 2c → 7a, 6a (also needs 3b, done), 1c (needs 2b), then 5a/5b, 6b–6d, 7b/7c, 8b, 8c, 9b.
- ESA's repo has someone else's uncommitted work: never edit it. The vendored copy is 0475dfa (0a).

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
| 4c | tests **passed** (try 2; orchestrator reworded G106's reason and T8's clause); **done** (impl passed review, 359/359; committed with 4f's git.ts, which tools.ts imports; final review: no changes; G139, G140) | tests 1, impl 0 | G106–G109; T8 is a G106 clause; open: the "unreachable before any push" order (seam 2) is pinned by neither 4c nor 4f yet (goes to 4f) |
| 4d | **done** (final send-back: exact fleet tool names in the guard, a throwing probe takes G113's path, startMode before the attach, the warning as a toast; its review passed; orchestrator: the guard holds the mirror while start reads, 2 s git timeout); commit also wires 4e and 4g into client/index.ts | tests 0, impl 0 | G110–G113, G126, G136, G137 |
| 4e | **done** (0caae4e; final review: hydrate only after a good read) | tests 0, impl 0 | G135 |
| 4g | **done** (c6cd070; final review: lookalike markers neutralized, send only when asked) | tests 1, impl 0 | follow-ups listed beside G135 |
| 4e (tests) | tests **passed** (wakes.test.ts, fake-fleetd's strict poll_wakes copy, sync, digest retype) | tests 0 | G114–G117; seam: wakesBody/wakesOnReply and ffBody/ffOnReply called by name from attach.ts's poll |
| 4f | unit tests: review 1 failed (4d's start-time `rev-parse --show-toplevel` counted as a violation), fixed; review 2 failed (the "unreachable before any push" test never let a poll fail, so a tools.ts reading the poll-written connection state failed), fix sent; e2e waits on 2a's commit. 4c's and 4g's committed tests got the same start-probe exemption (a0f0c20, f53d7db); review 3 failed (the "git cannot start" test passes a rejecting push via the world's catch-all, and its runs are unchecked); Fable ruling applied (hygiene asserts no call reached the fallback; a new F8 per-request test); its review **passed** (e101bc7); impl review 1 failed (ffOnReply ran git in a checkout path fleetd chose, so a planted repo's config commands would run as the owner), fixed; review 2 **passed**; **done** with 4c's commit (final review: no changes; G141); e2e waits on 2a | tests 4, impl 1 | G119–G121 |
| 4g (tests) | tests **passed** (try 2; orchestrator: exact unconfigured message, stderr first line only) | tests 1 | G122–G125; the "markers only as fences" rule and the "git ok but bundle missing" case are kept by the code, not pinned by a test |
| 2a | **tests passed** (after the owner's go-ahead: one more row, review passed; see "2a block"); implemented (91/91, full suite green); impl review 1 failed (`project add` as the owner read fleet's `<state>/gitconfig`, so a planted upload-pack hook ran as the owner), fixed; impl review 2 failed (the undo's recursive rm followed a symlink fleet can swap in under `<projects>`), fixed; impl review 3 failed (a symlinked `<projects>`, `<state>` or `<config>/projects` itself is followed, no race needed; and fleet can plant a gitProxy in the clone's config between the listing and the fetch, which ran as the owner); Fable ruling applied; its review failed (existing-clone plants: commondir, symlinked refs/objects); **BLOCKED for the owner** (G133); impl 4 (tests: 3 tries, a Fable ruling (G98), the final fix, a failed final review, the owner's ruling, the post-ruling fix and its failed review) | tests 5 | `~/.netrc` and `~/.config/git/ignore` leaked via inherited HOME; repo `credential.helper`; ruling: no-flag default is `fleet`'s home, refuse without a `fleet` user |
| 3a | **done** (impl 1 fix: key cap, timers, Teredo, dial fallback; final send-back: live-tunnel cap, in-flight DNS slots) | tests 1, impl 1 | ruling: also block NAT64, 6to4, 198.18/15, 192.0.0/24, fec0::/10 |
| 8a | **done** (tests 2 fixes; impl 3 tries + a Fable ruling, R1–R10 in helpers.ts; fuzzed 500k inputs) | tests 2, impl 4 | STEP-2-PLAN §2.7 is stale: `by: number|null`, `kind`, the extra SchedInput fields | current model = in-flight, else resident with ready work; loadMs tie-break; split by rule |
| 9a | **done** (data passed re-review; two test nits by the orchestrator) | data 1 | spec routing didn't fit planJoinRelease; qa ran build and ci; fact-gatherer lacked Write |
| 4a | **done** (tests 4201f6f; impl passed review; final review: attempt validated, author, test name) | tests 0, impl 0 | |
| F4 | **done** (final review: an issue whose account is no longer configured is refused) | tests 1, impl 0 | |
| 1d | **done** (local j-65001a; final review: unsubscribe on close, listener throws kept from ESA) | tests 0, impl 0 | |
| 1a | **done** (local j-6ddef6 config, j-ebf596 monitor; impl 1 fix: router reports never clear auth, polled auth re-arms the job set, key gate resets it; final: a job auth report yields to the key gate) | tests 0, impl 1 | open: a read in flight before an auth report can count toward clearing it |
| 1b | **done** (local j-c9899d; impl 1 fix by the orchestrator: strict schemas, non-empty text, own-property lookups) | tests 0, impl 1 | empty `citations: []` is left to the gate's validator |
| 3b | **done** (tests 1 fix; impl 0; final send-back: strict tail check, realpath'd binds, --new-session; orchestrator: a ro/rw source covering home throws) | tests 1, impl 1 | open: bwrap re-follows symlinks at mount (TOCTOU; `--bind-fd` would close it) for paths a worker can write; a home bind reached through a symlink mounts at its target |
| F3 | **done** (tests 2 fixes; send/list/read local j-9cd604, import Claude; impl 2 fixes: writes inside the rollback, 255-byte names, head-name and non-commit refusals, ParcelRepo methods, the test port's EPIPE) | tests 2, impl 2 | the four calls answer 404 until main.ts wires them after 2a |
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

| j-0db8ab | implement | 0e artifact port + repo from Claude typed stubs | ~6 min, 1 session | success, 38/38; failed review 1 | FIFO artifact hung the event loop (no O_NONBLOCK); no size cap. Stubs' rules were followed exactly; the gaps were edge cases the stubs didn't name. |
| j-8f5d19 | implement | 0c swap rows (2 files, existing code) | ~12 min, 2 sessions | success, 95/95; failed review twice | midSwap not cleared; restart adoption; writes outside tx; then an outage signal read from stored state. Fixed by Claude passes. |
| j-65001a | implement | 1d LeasePool from a test header alone | ~6 min, 1 session | success, 11/11; passed review | two [should]s (unsubscribe on close; listener throws reaching ESA), fixed by the orchestrator. |
| j-c9899d | implement | 1b buildDelegate + result tools from headers | ~8 min, 1 session | success, 18/18; failed review 1 | schemas didn't refuse unknown keys (pi then widened a citation). Orchestrator fixed. |
| j-8e556c, j-9a68c7 | implement | L1: 4 mod lib files, 2 jobs | ~30 min each (4 jobs sharing 2 slots), 1–2 sessions, ~730k prompt tokens for schemas | success, 35/35; failed review 1 | schemas looser than fleetd's zod (minLength, rounds, unsafe integers). Both jobs invented stand-in engine types (the types dir is gitignored, absent in worktrees). |
| j-6ddef6, j-ebf596 | implement | 1a config half, monitor half | ~9 min each | success, 246 and 109 pass; monitor failed review 1 | a router report cleared a polled auth error; an early clear. Fixed by Claude. |
| j-66a1af | implement | F2 unseen (store repo, handler, schema v4, wiring) | ~20 min, 3 sessions | success; passed review | edited one extra test file (an exact call table) and said so. |
| j-9cd604 | implement | F3 send/list/read | in progress at handoff | asked a good question (protocol.ts wiring outside its brief) | |
| j-d94e7c | — | cancelled: the orchestrator sent a garbled brief | — | — | orchestrator error |

Assessment update (14:25): from typed stubs or a complete test header, the 27B reaches green in one session and its code reads cleanly; reviews still find about one real defect per job, now mostly security or consistency edges (a FIFO, unknown keys, a looser schema than the server's) rather than logic. Four jobs on two slots made each one ~3× slower. A job that needs to touch files outside its brief now asks (j-9cd604) or reports it (j-66a1af), which is the right behaviour.

MCP / ESA notes so far:
- `job_status` long-polls only 50 s. Every poll costs the orchestrator a full context resend. Waiting with a background shell loop on `<cwd>/.esa/jobs/<job>/result.json` works and costs nothing until it fires. A blocking `wait_jobs([ids])`, or a completion notification, would avoid the workaround.
- The sandbox binds only the main checkout's root `node_modules` (`sandbox.dep_dirs` is user-config only), so a nested package needs the workspace layout. Per-delegate `dep_dirs`, or matching `*/node_modules`, would remove that constraint.
- A job's question (state `waiting_input`) is invisible to a `result.json` watcher, so it times out. Fixed on this side with a watcher on `job.json`'s `state` (`~/.local/state/external-subagents/jobs/<job>/job.json`) that also wakes on `waiting_input`. The watcher should also wake on `waiting_input` (watch `job_status`'s state, or ESA could drop a `question.json` beside `result.json`); an MCP notification would be better still.
- The result's `base` is the job's start commit. Diffing the branch against a later HEAD shows unrelated deletions, so take files with `git checkout esa/<job> -- <paths>`.

### Proposed design-doc changes

STEP-1-PLAN.md §7, G1–G31 (building on the proposed defaults). G31 is the config defaults no doc gives (aged-ask threshold, retention, parcel caps, n-gram loop settings, ...).

From step 2's test reviews (2026-10-20; numbered after STEP-4-PLAN's G72):
- G73 (0c, overturns 7b): a failed model load ends its swap row with `model_loaded` null instead of leaving no row, so the scheduler's held/waiting record of the load survives. **Confirmed by the owner 2026-10-20 18:15** (7b wrote rows only at a finished swap, so a failed load had none; step 2 opens rows at the first loading poll, and deleting one would lose held/waiting). Readers treating rows as residency changes skip `model_loaded` null.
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
- G97 (0b review, for the owner): `raiseIssue` swallows store errors (0e's pin "logged, not thrown"), so the outbox marks a failed raise 'done' and the issue is lost. Proposed: rethrow, so a failed raise settles 'failed' and escalates. **Accepted by the owner 2026-10-20 18:15.**
- For 5a (0b review): the `deliver-answer` op has no question id and the answer's own tx closes the question, so §2.4's "check the question is still open" can't detect a duplicate; 5a dedupes on `key`.
- G98 (2a, amends G43; Fable ruling after three failed reviews): a `-c` denylist cannot hold (no env skips `$GIT_DIR/config`; per-protocol keys beat `-c protocol.allow=never`; `safe.directory` is void with one uid). Before every command fleetd's `git()` runs `git config --show-origin --list -z` and refuses any entry not from the command line, `<state>/gitconfig` or the repo's common `config`, and any key outside what fleetd writes (`core.{filemode,bare,logallrefupdates,ignorecase,symlinks,precomposeunicode}`, `remote.<n>.{url,fetch,pushurl}` with an https GitHub or absolute-path url; value-pinned, owner's ruling 2026-10-20 18:15: `core.sharedrepository` = `1`, `receive.denynonfastforwards` = `true`, `core.repositoryformatversion` ∈ {`0`,`1`}, `extensions.objectformat` ∈ {`sha1`,`sha256`}, and no other `extensions.*` key, since e.g. `extensions.worktreeconfig` makes git read per-worktree config files). The `-c` set (hooksPath, fsmonitor, protocol allow-list, submodule settings) stays as depth. `project add` never runs `git()` on the owner's checkout: the clone fetches from the checkout path.
- For 2b/2c (2a review and Fable probe, git 2.53): under the full `-c` set only `add -A` on an already-tracked gitlink whose nested tree changed runs the nested repo's `filter.*.clean` (status/diff/commit/write-tree do not). The gate lists gitlinks (`ls-files -s` mode 160000) and untracked dirs containing `.git` before `add -A`, excludes or `rm --cached`s them, and records a policy violation.
- STEP-4-PLAN §2.2 is stale for 4b: `call($, options, name, body?)` (options passed in; module variables are lost on reload), never rejects; mod-side codes `unconfigured`, `unreachable`, `bad_response`; fleetd's codes pass through. Rulings: a reload clears a 426 stop; a reload reuses a live attachment for the same session id; recovery clears the status line; concurrent 410s share one re-attach.
- Local jobs on `mod/` (L1): the engine-laid `mod/.claude-plugin/types/` is gitignored, so a job's worktree lacks it and the job invents stand-in types to run `tsc -p mod`; take only the `.ts` files and type-check in the main checkout.
- G99 (F2 review): no plan item raises the completion issue (DESIGN §9: spec merged; a task or pipeline done, failed or cancelled), so `unseen` returns no completions until one does; producers import `UNSEEN_EVENT_KINDS`. Assign to step 2's close path (9b) and 8b.
- G100 (F2 review, amends G66): a deferred digest wake is not "kept for fleet_unseen" (F2 reads only issue_events and parcels); digest acks and issue-chat delivery don't move the unseen cursor, so `unseen` may repeat news already delivered.
- Rulings (F2): `unseen` returns at most 100 items (id order per source, merged by `at`, `{ items, more }`); only the newest unseen wait per issue; items carry the issue title.
- G101 (F2 review): the mod's `status.unseen` (STEP-4-PLAN:116, the band) has no source: fleetd's `StatusRes` has no unseen count, and calling `unseen` moves the cursor. Proposed: `status` returns `unseen` from `SeenRepo.peek(account)` (capped at 100) plus `more`. STEP-4-PLAN:136's unseen reply also needs `title` and `more`. **Accepted by the owner 2026-10-20 18:15.**
- Ruling (3b review): `paths.egressRun` is the egress proxy's socket dir, never inside socketDir or configDir; `egress` stays the refused-log dir (G75).
- G102 (F1): digests never go to issue chats (narrows DESIGN §2's "anywhere"; §9 gives issue chats their own socket news); the plain renderer tells only changes into done, failed, dep-failed, cancelled, needs-input, needs-approval, escalated (narrows G65); acks are by account and idempotent; one wake cursor per (account, project), an unacked wake resent and holding its key; `ff_done` appends to the merge's issue without reopening it.
- G103 (F1, for 5a): the issue-chat `poll_wakes` fallback (DESIGN §9) is 5a's ("delivery into a chat"); it adds a third reply key, absent when empty.
- For 4e/4f (F1 review): L1's `Wake` type still has a `kind: 'ff'` variant (mod/hooks/lib/digest.ts, test/mod-lib/digest.test.ts): retype it as the digest shape only (G88). STEP-4-PLAN §2.2 sends `ff_done: {wake, …}` but F1's strict schema takes `{id, outcome, head?}`. 4b's fake fleetd answers `{ wakes: [] }` to every poll and validates no body: give it a copy of F1's strict schema, resends and `ff_requests`, checked by the sync test.
- G104 (F3 review, for the owner): the socket's 1 MiB `MAX_BODY_BYTES` (protocol.ts:21) can't carry a file over ~760 KiB, so DESIGN §3's 50/100 MiB parcel caps are unreachable. Proposed: a staged chunk upload (≤512 KiB per call; `parcel_send` names the staged ids), keeping the body cap and the 30 s fetch limit. **Accepted by the owner 2026-10-20 18:15**; not on the build path yet (assign with F3's follow-ups).
- G105 (F3): at most one git item per parcel (narrows DESIGN's "git items"); `.git` is refused as an item name; imported files go under `parcel-<id>/`; import resolves the `parcel:<id>` arrival issue; import fetches with `transfer.fsckObjects=true` and a 60 s git timeout. Proposed for later: `parcel_read { parcel, item }` to show a file's contents without importing.
- For the owner (4b review, for step 6's band): an attach refused by fleetd (403/400) leaves connection 'ok' and attachment null, so the band can't show it; proposed: a 'refused' connection state in the $.state contract. **Accepted by the owner 2026-10-20 18:15**, for step 6's band.
- For the owner (F3 review, beside G104): nothing caps a bundle's inflated size (a zlib or delta bomb within the file cap); only the 60 s timeout bounds it. **Owner 2026-10-20 18:15: add a disk cap**: fetch into a staging dir and abort past a fixed limit (proposed: 10× the parcel file cap; G31 holds the config default), then clean up the staging dir.
- For 2a (F3 review): a git runner writing to a child's stdin needs a `'error'` listener (EPIPE when git exits first).
- Open for 4b's tests: register.test.ts answers no `http.fetch`; once 4b attaches, its tests must answer a minimal attach reply.
- G106 (4c, for the owner): a fleet tool's failure is answered `{ result: <text> }`, never `{ deny }`. Trade-off: `{ deny }` reaches the model as an error result, `{ result }` as a normal result whose text says what failed. Clause: a failed answer carries no HTTP status or number except those in the message call() returns (no invented task id).
- G107 (4c): `fleet_status`'s text carries running, queued and asks_pending (and unseen once G101 lands). G108: envelope keys (`tool`, `tool_use_id`, `agentId`, `consent`, `requestMeta`) are stripped before the call, since fleetd's schemas are strict. G109: the mod adds no `project`; fleetd defaults it. STEP-4-PLAN §2.3's `fleet_status {root?}` is stale (fleetd's status takes `{}`).
- G114 (4e): `$.state` `fleet.wakes` is `{ submitted: number[]; deferred: number }` (replaces `lastDelivered`): F1 routes at every poll and resends held wakes, so a lower id can arrive and a high-water mark would ack and lose it. `deferred` counts wakes held back (G66). The implementer updates mod/types/index.d.ts and register.test.ts:215.
- G115 (4e, 4f, replaces the PollPart seam; the engine refuses `$` passed to anything but a top-level function): wakes.ts exports `wakesBody($)`/`wakesOnReply($, options, data)`, git.ts `ffBody($)`/`ffOnReply($, options, data)`; attach.ts's poll calls them by name.
- G116 (4e): fleetd's `status` has no open task ids or project list (G101 adds `unseen`), so G72's post-compaction summary carries the counts only. Open (4e review): the `fleet.status.unseen` the mod writes has no source until G101 is built.
- G117 (4e): a subagent's compaction and a precompute get no summary turn; whether installing a precomputed summary dispatches `session.compact` again is an unverified engine fact.
- STEP-4-PLAN 4e's "issue-chat fallback delivered the same way" contradicts G102/G103; 4e follows the rulings (an issue chat never submits a digest).
- G122 (4g): a parcel's git ref must be a branch name: empty, anything under `refs/` outside `refs/heads/`, and what fleetd's import refuses (`..`, `:`, `*`, `?`, `[`, `\`, `^`, `~`, whitespace) are refused before any process runs. G123: `parcel_list` previews are sender text and fenced like `parcel_read`'s content. G124 (for the owner): `fleet_parcel_import` leaves `project` out when not given and fleetd defaults to the attachment's project (STEP-4-PLAN:208 reads as the mod filling it in; either works). G125: who refreshes `$.state` `status.unseen` after `fleet_unseen` takes a page is open (follows G101).
- STEP-4-PLAN §2.2 is stale for parcels: `parcel_read` answers `{id, from, to, at, note, items}` with file and git items as `{name, bytes}`; `parcel_list` requires `box` (the mod defaults `in`); unseen item ids are unique only per kind.
- G127 (2a impl review, for the owner): `git push fleet` runs as the owner against a clone `fleet` can write, and a repo's own `core.hooksPath` beats a global `/dev/null` (probed), so a hook `fleet` planted in the clone runs as the owner on every push (DESIGN §2b). Proposed: the client mod (4f) pushes with `--receive-pack='git -c core.hooksPath=/dev/null receive-pack'`, and fleetd's own clones never carry hooks.
- G128 (2a impl review): `<state>/gitconfig` is the one config source git() trusts wholesale; pin its content (only the keys `ensureGitconfig` writes) in the same check.
- G129 (2a impl): `<projects>` must be setgid with group `fleet` (an owner-run `mkdir` gives the owner's primary group); `project add` sets or checks it. The reviewer believes an explicit GIT_DIR skips git's ownership check, so the group, not "dubious ownership", is the real problem (unverified with one uid).
- G130 (2a impl): git()'s errors carry argv and stderr; §2b's per-command GitHub credential helper must never pass a token in `-c`, or errors need redaction.
- G131 (2a impl): the gap between git()'s config listing and the command is closed only because sandboxes bind git dirs read-only (DESIGN §12); DESIGN should say so.
- G132 (2a impl review): with `--source/--org` and a GitHub origin, the key's repo part is the checkout's basename while `forge_remote` names the origin's repo; the test header leaves it open.
- G133 (2a impl review 2, for the owner): the owner-run steps of `project add` (init, fetch, any undo) act inside `<projects>`, a tree `fleet` owns and can rename entries in, so any check-then-act there can be raced (a probe made the old undo delete a victim dir through a swapped symlink). G131 covers sandboxes, not fleet itself. Built: the owner never deletes under `<projects>`; dirs are checked by fd. DESIGN should either root `<projects>` in a directory `fleet` cannot rename, or have `project add` run its clone steps as `fleet`. Fable ruling (2a impl, after review 3): owner-run code can only detect, never prevent, this class: the window between git()'s config listing and the command (fleet can plant `core.gitProxy` + `url.insteadOf`, `core.alternateRefsCommand`, `credential.helper`, `core.sshCommand` in the clone's group-writable config, which then runs as the owner; a probe ran a gitProxy so) and init/mkdir races on a path. Built: every path component checked for non-root symlinks, fd-verified dir writes, the clone id and branch re-checked after the fetch, `protocol.{git,ssh,ext}.allow=never` as depth. **Owner question:** should `project add`'s clone steps run as `fleet` (a fleetd call or `sudo -u fleet`; the owner then only pushes into the clone, with G127's `--receive-pack`), or does the design accept owner-run init/fetch inside a tree `fleet` can rename, defended by detection only? (G129 and G134 go with it.)
- G134 (2a impl review 2): `ensureGitconfig` runs as the owner in `project add`; before fleetd has ever run it creates `<state>` and `<state>/git-home` owned by the owner (0700), locking fleetd out. Tie to G129: `project add` should create state with group `fleet` (setgid 2770) or leave state creation to fleetd.
- G119 (4f): a failed fetch or status moves nothing and reports nothing that claims a move; the ff request is retried on fleetd's resend (F8 pins re-running on each resend). G120 (4f): `pushBeforeAssign` takes no input, so a fleet_assign naming another project pushes the cwd's project; the push runs `-C` the cwd or the git root (the attachment carries no checkout path; STEP-4-PLAN:201 says `<checkout>`). G121 (4f): "the chat is told" means a `$.ui.toast` or a non-debug `$.ui.log` line. (G118 dropped; seam 1 is G115.) If G127's `--receive-pack` is accepted, git.test.ts's push parser and `expectPush` need widening.
- G139 (4c impl review, for 4h): tools.ts and git.ts decide whether to push from the `$.state` attachment, while call() also falls back to `attachmentOf(sessionId)`; after a failed start attach and a later good retry in another dispatch, this dispatch's state shows null, so create_task goes out unpushed. Fix: git.ts falls back to `attachmentOf(await $.session.id())` as call() does.
- G140 (4c impl review, for STEP-2-PLAN 8c): fleet_result shows `summary` and the rest of the result unfenced; it is agent output that can carry fetched web text, so fence it as data (as G123) when 8c builds `result`. Also: fleet_status drops fleetd's `config_errors` (status.ts:33), so the owner's chat never sees G3's config errors (not pinned by G107).
- G141 (4f impl review 2): routeFf sends an ff request only to the project's newest chat; one sitting in a linked worktree or a nested repo skips it on every resend (git.ts runs a request only when `req.checkout` is the cwd's git root), so it never runs while that chat stays newest. Proposed: the client also accepts the main checkout of a linked worktree (parent of `--git-common-dir`, unprobed), and fleetd routes ff requests to a chat whose cwd is under the checkout. Also: a linked worktree deleted but not pruned, in a world-writable dir, could be re-created by another local user and `status` would run its fsmonitor; skipping prunable records would make update-ref move a branch still checked out there (F8 pins nothing moves), so the fix needs a widened argv table (a `--git-common-dir` match). Nits: a merge failing for another reason while ahead reports a false `diverged`; the ahead case reports head = local; ffOnReply is awaited in the poll (pinned).
- G127 amendment (4f impl review 2, probed): pushing with `--receive-pack='git -c core.hooksPath=/dev/null receive-pack'` still ran the fleet clone's `core.alternateRefsCommand` as the owner (a fetch did not). G127's proposed fix is not enough on the receive side; part of the G133 question.
- G138 (4f impl review): a malformed ff request, or one whose fetch keeps failing, is skipped or re-run silently on every poll, forever: the person is never told and F1 has no outcome that closes it. Proposed: fleetd validates an ff request before enqueueing it, F1 gains a `refused` outcome, and the mod toasts once per id.
- G135 (4e impl review): wakes.ts's one-submit-in-flight flag clears only when the submit settles; if the engine can drop a queued plugin prompt without settling it (on /clear, or the person clearing the queue; unverified), digests stall until a reload. Verify with a spike, or reset at session.end. Also (G114 amendment): a hot reload while a submit is out loses its ids, so a wake can be delivered twice (allowed by G67's at-least-once).
- G136 (4d impl review): unverified whether a `tool` or `agentId` key in a main-loop call's arguments (an MCP tool with a loose schema) can reach the guard's `e`; a short `claude -p` probe settles it. G113 consequence: a `/fleet` toggle in one session reaches another live session in the same project only at its restart.
- G137 (4d final review): an MCP server named `fleet` with a tool named exactly like one of the mod's (e.g. `fleet_status`) gets the same wire name `mcp__fleet__fleet_status`; `tool.call` carries no provider, so the guard cannot tell them apart (`tool.describe` has `e.provider`). Needs an engine probe of whether a server can take a plugin's namespace.
- 4g follow-ups (not built): send could refuse early, before the reads and the bundle, when the connection is 'protocol', two files share a basename, a file is named `<repo>.bundle`, or a name would exceed fleetd's 255 bytes (fleetd refuses all of these with a 400 today). G104 decides whether git items are usable at all: a bundle must fit the engine's 4 MiB read cap and the socket's 1 MiB body.
- G110 (4d, accepted by review): `/fleet on` stores `true`, `/fleet off` deletes the key or writes false; `$.state` `fleet.mode` is a mirror written at every start.
- G111 (4d, accepted): mode.ts owns the single `fleet` command until step 6, which extends that one registration; other arguments change nothing.
- G112 (4d): WebFetch, WebSearch and SendMessage are deferred on this build, and ToolSearch is not on DESIGN §10's allowlist, so in orchestrator mode they are unreachable. Proposed: while the mode is on, `tool.describe` answers `isDeferred: false` for the allowed built-ins (keeps DESIGN's list exact).
- G113 (4d): a `$.store` read failure. Proposed: the mode comes from the last good read (start or toggle); a failed read at start means off with a `$.ui.status` line; the guard's `.catch` covers only a guard that throws.
- G126 (4d review, for the owner later): Grep and Glob are not tools on engine 2.1.304, so with Bash denied an orchestrator-mode chat searches with Read only. The test keeps the names (harmless); whether to allow something else (e.g. read-only Bash) is a design question.
- 4d denies both `esa-mcp` (DESIGN's name) and `external-subagents` (the installed server name) tools.
- Ruling (4a): node:test files never live under `mod/` (`claude plugin test mod` loads every `*.test.ts` there); L1's tests are at the repo root under `test/mod-lib/`.
