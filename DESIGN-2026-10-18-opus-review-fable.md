# Cross-review of DESIGN-2026-10-18-opus.md (Fable, 2026-10-18)

Checked against the nine sources in the stated order (DESIGN.md with its uncommitted edits, SPIKE.md, REVIEW-2026-10-11, PIVOT-2026-10-11, TEMPLATES-2026-10-12, HOUSEHOLD-2026-10-16, ESA-2026-10-17, PIVOT-2026-10-17 with RC-SPIKE-2026-10-17) and against the parallel pass, DESIGN-merged-fable.md. Section numbers below are the Opus document's unless marked "mine". Labels A1…, B1… are fixed; cite them as written.

**Verdict.** The two merges agree on every settled decision. They differ in how the unruled REVIEW items are treated (Opus applies ten and leaves seven open; mine applies all and flags them), in a few names, and in one mechanism (the grey zone for local workers, A3/D12). Opus's document is the better base for the final DESIGN.md: it keeps the ESA extension table, a fuller engine-facts section and the deferred-template sketches, and its term hygiene is stricter than mine (D6). It needs the B-list fixes, the C-list sentences, and the rulings in §G. Where mine is wrong I say so (D6, D9, D12, E1).

## A. Against the sources

- **A1. §12, "Non-Qwen models are planned, which is why characterization lives in config."** Not in any of the nine sources; it comes from the session's auto-memory (`project-fleet-decisions-and-endpoint.md`). True as the user said it, but the merge was to be from the listed files. Keep with a source note or drop.
- **A2. §13 lists "A `-p` process in bubblewrap with a private `/run` has no cross-session socket" among measured facts.** It is PIVOT §9 S4, unverified, and §15 A-S4 says so. Move it to §15 or mark it expected rather than measured.
- **A3. §6 Grey zone, local worker: "asks through its ask tool and its job waits on the reply (X8)".** ESA's change set supports this ("delivered through X1's deny reason and X8's reply"), but X6 keeps `awaiting-approval` in the result schema, which only matters if a job can end with it, and §4 Outcomes still lists the outcome for every worker. Nothing says which applies when. Recommend one sentence: a local worker waits on an `ask_parent` for approval (live, no lease after the grace), and the `awaiting-approval` outcome is for a job that ends while parked (a stop with handoff, X9), replaced from the handoff on approval (X10). My pass has the opposite gap and is the wrong one: it ends the turn with the outcome and then "resumes by reply", which ESA cannot do for a job that has returned its result.
- **A4. §9 Issues, "a result (a spec merged, a pipeline failed or cancelled)".** REVIEW Item 17 also names a `kind: task` assignment reaching `done`. A directly assigned single node's completion is not an issue as written.
- **A5. §15 Item 28 left open while §4 States keeps `blocked`.** ESA X6 (the later source) fixes the outcome `blocked`, so only the state can be renamed; leaving the overload in a doc whose standing rule is one term, one meaning is the one place Opus's "leave unruled items open" criterion costs something. See D2.
- **A6. §15 A-P1 listed open, but applied.** §8 (one 0600 file per account, re-read on change), §9 (`/fleet token`) and §12 (`fleet token set`) adopt the proposal. Either drop it from the open list or mark it "applied as proposed, confirm".
- **A7. §12b "past the household the answer is the API".** PIVOT §11 poses whether a shared fleetd is covered as "the first thing to settle" and only says the memory rule points at the API. The wording states the conclusion more firmly than the source.
- **A8. §4 Record: round limits "can be set per assignment (§10)"**, but §10's `fleet_assign` schema has no `rounds` field. Add `rounds?` or drop the claim. (Mine has the field.)

## B. Internal inconsistencies

- **B1. §2 Work isolation: the spec worktree is "touched only by integrates, one at a time".** §4 Merge also merges the target into it (R12) and §4 Land pushes from it. Say "touched only by fleetd's acts, one at a time".
- **B2. §4 States, `needs-approval`: "Shown in the pane and raised as an issue".** §9 and the appendix say a tool ask becomes an issue only when aged and a check by `user` at once. Make the state text say which.
- **B3. §9 states the session socket as the delivery path for later news, then N-P3 says the path is open.** Say "provisionally" or pick one; the appendix leans socket.
- **B4. §4 Cards, "Signals ... never blockers".** Avoids "gates" (good), but `blocker` is ESA's outcome name mapped in §2a. "Never limits" or "never grounds to stop".
- **B5. §16 step 2 "ends with one card through tests ⇄ judge-tests stubbed by a fixed verdict".** A card starts at `facts`, and the fact-gatherer is an Anthropic type built in step 3; the step's end-to-end needs a hand-written fact sheet. Say so. (Mine has the same gap.)
- **B6. §3 roles table has no `user` or `external` row** although §4 Templates defines both as performers and §3's table is where "runs where" lives. Optional.

## C. Omissions against the sources

- **C1. Subscription standing for `claude -p` agents** (PIVOT §2, second bullet: the 2026-10-07 help page allows `claude -p` and local harnesses on a subscription; the user's working rule) is not stated. §9 carries it for issue chats and §13 for the rc daemon only. One sentence in §2 or §3 Accounts.
- **C2. PIVOT §6 "The principle"**: fleetd holding a token it hands to engine processes is the same trust as `~/.claude/.credentials.json`, and fleetd still makes no model request. One sentence in §11a; it is the answer to the first objection a reader raises.
- **C3. PIVOT R3's rejected credential shapes** (a login config dir bound into the sandbox; per-session copies of `.credentials.json`) are not recorded, so they can be re-proposed. A clause under A-P1.
- **C4. ESA §1 and P5**: the `esa-mcp` wrapper is out of scope and expected to be removed from Claude once the fleet is built; the orchestrator-mode allowlist already denies its tools. Not stated. One clause in §10 or §12a.
- **C5. PIVOT-17 §2.6**: SendMessage from another Claude session is delivered into a `--remote-control` session and not held, even in `default` mode. Not in §13; relevant to N-P3, since a peer session is a third delivery path.
- **C6. DESIGN §5's note on holding at the pre-tool check rather than after the tool** (a per-tool refinement if swap-backs idle the GPU) is dropped. ESA's yield is at `tool_call`, so it still applies. Optional.
- **C7. HOUSEHOLD R8's "she has the same interfaces he does"** survives only as "the second person needs none of them" (§9). R9 and PIVOT-17 R2 justify the emphasis; a half-sentence that her terminal chat has the same mod, with orchestrator mode simply on, would keep R8.

## D. Where the two merges differ

- **D1. Unruled REVIEW items.** Opus applies 1, 2, 7, 9, 10, 15, 17, 19, 29, 33 and leaves 3, 11, 12, 14, 20, 28, 34 open (§15); mine applies all and lists them in its §17. Opus's criterion is not stated (why 1 and 17 but not 3 and 28). The shapes Opus lists under "not yet ruled" are the ones I applied, so either document can take the rulings. Recommend ruling the seven in one pass (§G).
- **D2. `blocked` state (Item 28).** Mine renames it `dep-failed`; Opus keeps it. Recommend the rename: the outcome side is fixed by ESA X6, and the one-term rule is standing feedback.
- **D3. Item 14, the swap quantum within a class.** Mine applies it (`policy.json` `swap_quantum`); Opus leaves it open. HOUSEHOLD R2 says "within one class Item 14 stands as written", which reads as adoption, while HOUSEHOLD §5 says "its ruling, when made". Recommend adopting: the X3/X4 hold-and-release mechanism needs some switch rule, and R2's alternation already assumes one.
- **D4. The "what have I not seen" tool.** Mine keeps it in the client mod (HOUSEHOLD §5: "in the mod and the MCP front alike"); Opus moves it under N-P5 with the MCP front (PIVOT-17 P5's wording). Recommend keeping it in the mod whatever P5 decides: its purpose (she refers to something she was told about, in a fresh conversation, with no setup) holds for issue chats and her terminal chat; P5 decides the front, not the tool.
- **D5. Non-software template sketches**: §4 outline (mine) vs §12b Deferred (Opus). Opus's placement is right; they are deferred.
- **D6. §12b's name**: "Deferred" (Opus) vs "Later phases" (mine). Opus is right: TEMPLATES §5 reserves "phase" for the router's per-instance phase. My pass says "later phase" five times and must change.
- **D7. `endpoints.json`**: `backend: claude | esa` (Opus's own name, flagged) vs `api: anthropic, auth: oauth-token` (mine, PIVOT's). PIVOT's `api` field was about the wire protocol; with ESA, fleetd speaks no protocol to the local endpoint, so the backend is the right axis. Recommend Opus's field, keeping `auth` on the Anthropic entry.
- **D8. The people.** Opus writes "the owner", "the second person", and defines "the user" as the pipeline account's person; mine follows the sources ("him", "her", "she"). Opus's is more durable in a spec and matches HOUSEHOLD's "repo owner". Recommend Opus's, with one line saying who the two accounts are today.
- **D9. `rounds.qa` default.** Mine invents 2; Opus says no source gives one. Opus is right; mine must flag or drop it.
- **D10. Where the Anthropic spike sits in §16**: start of step 2 (Opus) vs step 3 (mine, PIVOT's placement). ESA's change set makes the Anthropic launcher half of step 2, so the spike belongs there. Opus is right.
- **D11. Issue chats in §16**: step 6 after the launchers (Opus) vs step 5 before the UI (mine). Either; Opus's note to check N-S1 and N-S2 before relying on them for the second person is the useful part.
- **D12. Grey zone for local workers**: see A3. Opus's reading, plus the clarifying sentence.
- **D13. An issue chat while a live terminal chat is attached.** Mine sets a provisional default (every wake opens or updates an issue chat; a live chat gets the digest too); Opus flags it as unaddressed under N-P3. Needs a ruling either way; the alternative default is "no issue chat while a live chat in that project has shown the item".
- **D14. `fleet_verdict` fields.** Mine adds `spec`, `acceptance`, `rollback_to` (Items 11, 12); Opus adds only `target` and leaves the rest open. Follows D1.
- **D15. A terms section.** Mine has §0 (TEMPLATES §5 naming plus the ESA mapping); Opus has only the ESA mapping in §2a. The final wants both: §0 for the document's own terms, §2a's X-table kept verbatim.
- **D16. `fleet_assign` account.** Mine has an `account?` argument; Opus defaults it to the chat's own with no override. No source needs an override; Opus's is simpler.
- **D17. Both drop `kind: spec`** (DESIGN's spec-revision node) and run a revision through the ladder. Agreement, noted because DESIGN had the node.

## E. Opus is better than my pass; take these into the final

- **E1. Integrate commits the resolved conflict tree with two parents** (`commit-tree -p <card head> -p <spec head>`) before merging, since the R18 path skips the gate. Mine never commits the fix; its integrate would merge a card branch without the resolution.
- **E2. HOUSEHOLD R3's patient cap may double-count the free slot** (`max_parallel` is already `total_slots - 1`). Mine repeats R3 without noticing.
- **E3. "steering" and "profile" overloads flagged** (§5 steering vs `/fleet steer`; ESA profile vs platform profile vs image profile). Mine has both overloads.
- **E4. `rounds.qa` has no default** (D9).
- **E5. X2 extended to the streamed text**, which the n-gram repetition check needs. Mine assumes it.
- **E6. Term hygiene**: "Deferred", "a type's definition marks grey" (not "owner"), "never blockers" (not gates, though see B4).
- **E7. "Issue" as a defined noun** unifying the wake list in §9, and §13 organized by process kind.
- **E8. Active time excludes "waiting for a lease"**, the ESA-era wording.
- **E9. A token near its one-year expiry raises an issue** (PIVOT §12 change set's token-expiry wake). Mine covers only the authentication failure.
- **E10. "A card pipeline closes when it integrates or is cancelled."** Mine omits the cancel case for cards.
- **E11. TEMPLATES P13's note** that turns per task are worth watching, since each Read on a local model is a round trip.
- **E12. The full Anthropic stop sequence kept** for a future writable type; mine reduced it to interrupt and kill.

## F. Terms in the Opus document

- "issue", "hold", "park", "lease", "gate", "attempt", "replacement session" each carry one meaning.
- "owner" is the account that runs the fleet, and also "the owner's project" (llama-router) and HOUSEHOLD's "repo owner"; the same person today. Say so once in §3.
- "result" carries four senses: the engine's end-of-turn `result`, ESA's job result, `fleet_result`, and §9's "a result" as an issue kind. Call the issue kind "a completion" (Item 17's word).
- "approval" is both a grey-zone permission ask and a check by `user`. DESIGN already had both senses (a tool ask, a land); acceptable, but §6 could say "permission approval" where it means the ask.
- "test" is unavoidable (`merge.json` `test` and `unit_test`, the `tests` node, `rounds.test`, test runs); fine.

## G. What to rule, in one pass

1. REVIEW Items 3, 11 (with whether `rounds` reset on a revision), 12, 14, 20, 28, 34. The shapes are in Opus §15 and applied in mine.
2. A-P1 (confirm as applied), A-P3 (read-only worktree for read-only types; both passes assume it).
3. D4: the "not yet seen" tool in the mod regardless of the MCP front.
4. D13: whether an issue chat opens while a live terminal chat has shown the item.
5. A3/D12: the grey-zone mechanics for local workers (live `ask_parent` wait, the outcome only for a job that ends while parked).

Corrections to my own pass, whichever document goes forward: D6 (no "phase"), D9 (`rounds.qa`), D12 (grey zone), E1 (two-parent commit), E2, E3, E9, E10.
