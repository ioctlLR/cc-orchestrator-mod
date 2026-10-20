# Build status

## For humans

What changed: created 2026-10-19 22:21 -05:00; build started on branch `build/step-1`.
Human section checked: 2026-10-19 22:21 -05:00

**Read this first**

- Now: planning step 1 (fleetd core). Nothing is built yet.
- Blocked: nothing.
- Needs you: nothing yet. Your queue is below.

### Progress

| Item | State | Last commit |
|---|---|---|
| Step 1 plan | in progress | — |

### Your queue (from BUILD-PLAN.md, not on the build path until you act)

| What | Unblocks |
|---|---|
| Router key `fleetd` in llama-router's `api_keys_file` | step 1 item 7 live `/status` check |
| `claude setup-token` | step 0 A-S checks, step 2 Anthropic half |
| Create the `fleet` user | bare-clone checks, step 7 |
| Issue-chat checks that need the app or your phone (N-S5 to N-S9) | N-P6, N-P5, step 5a |

<!-- agents: read the whole file. Humans can stop here. -->

## Agent detail

### Process (a successor session follows this exactly)

Per item: plan subagent if needed → test-writer → test review → implementer → implementation review → orchestrator's final-diff review → commit.

- **Commits:** one per scaffold or plan, one per passed review (tests, then implementation), one after the orchestrator's final review. Tests and implementation each start from a clean tree.
- **Try:** one fix plus one review. Tests and implementation each get 3 tries. After the 3rd failed review, a Fable subagent (`model: fable`) judges and proposes a fix; then exactly one more fix and review. If it still fails, that is a block: record every detail here and stop for the owner.
- **Final review:** the orchestrator may send back once (one fix plus one normal review). Comment/doc cleanup and one-line fixes the orchestrator does itself.
- **Reviewers** are fresh subagents that did not write the code.
- **Local models** (ESA MCP): swaps allowed freely. `scaffold` = Flash-Next, faster, more context, one slot, ~21 s load. `implement` = Qwen3.8-27B, slightly stronger at code, two slots, ~7 s load. Jobs start from a commit: commit first. Review `esa/<job>` with `git diff`, then run the result's cleanup command.
- **Briefs** give DESIGN.md §0 as vocabulary; no re-litigating DESIGN.md. A design gap becomes a proposed doc change listed below, and building continues.
- Owner updates: at most 40 words each. Do not use the `wrap_up` tool.

### Tooling (step 1 item 1)

TypeScript on Node 22 (v22.22.1 installed), `tsx`, `node --test`, matching ESA. ESA is `../external-subagents`, package `external-subagents`, exports `./core` → `dist/index.js`; run its `npm run build` before linking. ESA uses `typescript` ^7.

### Try counters

| Item | Phase | Tries used | Notes |
|---|---|---|---|

### Proposed design-doc changes

None yet.
