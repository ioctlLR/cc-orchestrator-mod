# Build status

## For humans

What changed: 2026-10-20 08:04 -05:00. Step 1 plan adopted (STEP-1-PLAN.md); item 1a's package scaffold committed.
Human section checked: 2026-10-20 08:04 -05:00

**Read this first**

- Now: step 1 (fleetd core), item 1a. The package is a root npm workspace so local-model sandboxes can see its dependencies.
- Blocked: nothing.
- Needs you: nothing yet. Your queue is below.
- The plan proposes 30 defaults where DESIGN.md is silent (STEP-1-PLAN.md §7, G1–G30). Building follows them; rule on any you disagree with.

### Progress

| Item | State | Last commit |
|---|---|---|
| Step 1 plan | done | 6813e55 |
| 1a scaffold | package in place; tests next | (this commit) |

### Your queue (from BUILD-PLAN.md, not on the build path until you act)

| What | Unblocks |
|---|---|
| Router key `fleetd` in llama-router's `api_keys_file` | step 1 item 7c, the live `/status` check |
| `claude setup-token` | step 0 A-S checks, step 2 Anthropic half |
| Create the `fleet` user | bare-clone checks, step 7 |
| Issue-chat checks that need the app or your phone (N-S5 to N-S9) | N-P6, N-P5, step 5a |

<!-- agents: read the whole file. Humans can stop here. -->

## Agent detail

### Process (a successor session follows this exactly)

Per sub-item of STEP-1-PLAN.md §3: plan subagent if needed → test-writer → test review → implementer → implementation review → orchestrator's final-diff review → commit.

- **Commits:** one per scaffold or plan, one per passed review (tests, then implementation), one after the orchestrator's final review. Tests and implementation each start from a clean tree. Parallel sub-items share the checkout and touch disjoint files; the orchestrator commits each by path (`git add <paths>`), never `git add -A`.
- **Try:** one fix plus one review. Tests and implementation each get 3 tries. After the 3rd failed review, a Fable subagent (`model: fable`) judges and proposes a fix; then exactly one more fix and review. If it still fails, that is a block: record every detail here and stop for the owner.
- **Final review:** the orchestrator may send back once (one fix plus one normal review). Comment/doc cleanup and one-line fixes the orchestrator does itself.
- **Reviewers** are fresh subagents that did not write the code.
- **Local models** (ESA MCP): swaps allowed freely. `scaffold` = Flash-Next, faster, more context, one slot, ~21 s load. `implement` = Qwen3.8-27B, slightly stronger at code, two slots, ~7 s load. Jobs start from a commit: commit first. Review `esa/<job>` with `git diff`, then run the result's cleanup command. Who does each sub-item: STEP-1-PLAN.md §5.
- **Briefs** give DESIGN.md §0 as vocabulary; no re-litigating DESIGN.md. A design gap becomes a proposed doc change listed below, and building continues.
- Owner updates: at most 40 words each. Do not use the `wrap_up` tool.

### Tooling

As built: STEP-1-PLAN.md §1 ("As built" bullet). Install from the repo root: `npm --prefix ../external-subagents run build`, then `npm install`. Run fleetd's tests from `fleetd/` with `npm test`, type-check with `npm run check`.

### Try counters

| Sub-item | Phase | Tries used | Notes |
|---|---|---|---|
| 1a | tests passed (05e2af3, try 2); impl (local) in review | tests 1, impl 0 | |
| 1b | tests | 1 failed review, fixing | pid-file lock passed; dev-only env hook unasserted; readiness race |
| 2a | tests: 1 failed review, fixing | tests 1 | pinned defaults with no source → G31 |
| 3a | **done** (3dc08ef; final review: no changes) | tests 1, impl 1 | `asks.scope` missed `type`, fixed |
| 3b | tests writing | 0 | |
| 6a | **done** (e749d3c; final review: no changes) | impl 2 | addon truncated non-integer fds, fixed |
| 5a, 5b | tests writing | 0 | |
| 7b | fixtures committed (22cdb24) | — | scaffold |

### Proposed design-doc changes

STEP-1-PLAN.md §7, G1–G31 (building on the proposed defaults). G31 is the config defaults no doc gives (aged-ask threshold, retention, parcel caps, n-gram loop settings, ...).
