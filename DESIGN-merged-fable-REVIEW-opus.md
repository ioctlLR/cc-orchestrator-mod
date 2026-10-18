# Cross-review of DESIGN-merged-fable.md (Opus, 2026-10-18)

Sidecar to `DESIGN-merged-fable.md`. Checked against the nine sources in the order the merge was asked to apply them (DESIGN.md at 9f9b1ce and its uncommitted edits, SPIKE.md, REVIEW-2026-10-11, PIVOT-2026-10-11, TEMPLATES-2026-10-12, HOUSEHOLD-2026-10-16, ESA-2026-10-17, PIVOT-2026-10-17 with RC-SPIKE-2026-10-17), and against the parallel pass `DESIGN-2026-10-18-opus.md`. `L<n>` is a line of DESIGN-merged-fable.md. Findings are labelled F1–F22; the labels are fixed, so cite them as written.

**Verdict.** The pass is complete and faithful on the big moves: no hub or warden, two agent backends, templates and the software stack, the household, ESA, and issue chats. It is also tighter than the Opus pass (97 KB against 125 KB) and has a useful glossary. Four things are wrong as written (F1–F4). About a dozen points the sources left open are ruled in the body, some without a note in §17 (F5–F9). There are a handful of internal contradictions (F10–F13) and gaps both passes share or one fills (F14–F17).

## A. Wrong as written

**F1. Local-worker parks do not work under ESA** (§6 Grey zone L334, Questions L337). Both paths tell a local worker to end its turn with `fleet_handoff { outcome: awaiting-approval | awaiting-input }` and resume it "by message" through ESA's reply (X8). But under X6, `fleet_handoff` is the job's result tool, so calling it ends the ESA job. `reply_job` answers a pending `ask_parent`; it cannot answer a finished job. A local worker that follows these instructions ends its attempt at every ask, and the reply has nothing to answer, short of an X10 replacement. This is the `claude -p` stub flow transplanted onto ESA.
*Fix:* for a local worker, a question and an approval request are both `ask_parent` calls. The job waits in `waiting_input`, holding no lease after `lease_grace_s`; the task parks; and the answer or the approval verdict is the reply. ESA-2026-10-17 §6 says the same: "delivered through X1's deny reason and X8's reply". Keep the `awaiting-*` outcomes for `claude -p` agents, or leave it to X6 whether local workers ever use them.

**F2. Orchestrator mode is forced on for the second person** (§9 L372: "For her account it is simply on wherever the fleet tools are"). HOUSEHOLD R9 says only that no `/fleet on` is needed because "the fleet tools are simply there". The `fleet_*` tools already work in either mode (base §2, §9). Turning the allowlist guard on for every session on that login would deny Bash, Edit and Write in exactly the sessions where proof-of-concept code is vibe-coded (HOUSEHOLD §2), which is the work parcels exist to carry.
*Fix:* the mode stays off by default for that account, and the tools are present in any mode.

**F3. "egress to api.anthropic.com only"** (§2 diagram L68). PIVOT R4 leaves the network shared (no `--unshare-net`) so the engine reaches the API. Nothing in any source restricts egress to the API host, so an Anthropic agent has the host's full network. PIVOT §6 makes the same claim ("no network beyond the API"), so the contradiction starts in the source.
*Fix:* either design an egress restriction (for example a namespace whose only route is HTTPS to the API, or a proxy) and add it to spike S4, or drop the claim. With today's read-only types (no Bash) the exposure is small; with PIVOT P2's Bash types it matters, alongside P4.

**F4. "Landing" still asks a person** (§1 L36; §10 L388). TEMPLATES renamed the old land to merge. The new land (push and PR, or build) needs no approval: TEMPLATES §4's table says so, and so does this pass's own table at L251.
*Fix:* §1 should say "merging", and L388's "no approve, land or merge tool: those are the person's" should drop "land".

## B. Open points the merge ruled on

**F5. Unruled REVIEW items stated as settled** (§17 L554 lists them as "applied"). Several are decisions, not corrections, and change behaviour:

- Item 3 (L272) moves `gave-up` from a direct escalation to a retried attempt failure. That is a behaviour change from the base's trigger list.
- Item 11 (L274) adds the verdict fields and decides that the card's rounds reset; Item 11 asked whether they should.
- Item 12 (L244, L384) adds `rollback_to`.
- Item 14 (L317) adds `swap_quantum`, with no starting value anywhere. HOUSEHOLD §5 says Item 14's ruling is still to come.
- Item 20 (L342, L459) adds `mcp/<server>.json`.
- Item 28 (L142–144) renames the task state to `dep-failed`.
- Item 34 (L354) keeps the latest handoff only.

Most follow the review's recommendation and may well be right, but only §17 says they are the merge's calls.
*Fix:* list them in §15 as "proposed by the merge, to confirm", or keep them open as the Opus pass does. Items 1, 2, 9, 10, 15 and 17 are filled the same way in both passes; Items 7, 19, 29 and 33 are corrections.

**F6. PIVOT-17 P6 is decided in the body and pending in §15** (§6 L344 against §15 L530). L344 lets a permission ask be answered in an issue chat "where the mod records the person's own plain-language answer to a question it raised", which is P6's first option. §15 lists P6 as pending, and §17 does not mention it.
*Fix:* pick one. If P6 is adopted, state that the answer must reach the mod through a question tool the person answers, never through the chat model's text, and keep spike S7.

**F7. Writable Anthropic workers deferred without a ruling** (§12b L488). PIVOT P2 is open, and TEMPLATES §7 says it "stays open". L488 makes it a later phase, and §17 does not record the call. L488 also says the agent role "would then need the compaction and result-cap hooks it dropped", which contradicts PIVOT R5's reason for dropping them (Claude compacts well).
*Fix:* list P2 as open, and drop or argue the hook claim.

**F8. `rounds.qa` 2 is invented** (L280, L461). No source gives a default, and §17 does not list it.

**F9. `fleet_unseen` and the `unseen` call are in v1** (§10 L383, §11 L402). The "not yet seen" tool was the pull half of HOUSEHOLD R10, which PIVOT-17 R3 replaced. PIVOT-17 P5 lists it among the pieces whose survival is open, and this pass's own §12b (L491) makes it conditional on P5.
*Fix:* move it under P5.

## C. Internal contradictions

**F10. Where a wake goes** (§7 L358 against §11 L402). L358 says that until P7 is ruled, every wake opens or updates an issue chat and a live chat also gets the digest. L402 says digests go to a live chat "and otherwise open an issue chat". L358 matches §17 (f); L402 should follow it.

**F11. Haiku's tools.** §6 L341 lists Haiku among the read-only types that get Read, Grep and Glob; L88 and L432 say Haiku has no tools.

**F12. Stop sequence** (§4 L295–298).
- "Used by … `/fleet pause`" contradicts §5 L323, where pause is a hold and stop is a pause plus the stop sequence. The contradiction is inherited from the base.
- "A judge or producer has no handoff to collect" contradicts L385, where producers end with `fleet_handoff` carrying their artifact. Killing a short read-only producer and re-running it is defensible, but say that this is the choice.

**F13. Small ones.**
- "Three channels" (L400) is followed by four.
- §0 lists "a policy wait" under hold (L17) and then defines wait as "not hold" (L23).
- The settings line hard-codes `"git": true` (L436), while L440 sets the git environment only for types with the git tools.
- PIVOT-17 P2 is both a later phase (L492) and a pending ruling (L530).
- `local_equivalent` sits in both `endpoints.json` models (L456) and `agents/<type>.json` (L458).
- In the diagram, L57 is one column short of the box edge.

## D. Gaps

**F14. The conflict path never commits the fix** (§4 L254 with L242). After an integrate conflict the card runs fix → review → integrate and skips judge-card, so no gate commits the resolved tree, and fleetd commits only at gates (L242). Integrate would then integrate a card branch whose head lacks the fix. TEMPLATES R18 is silent on this.
*Fix:* integrate first commits the resolved worktree, with the spec head it took in as a second parent (REVIEW Item 10's recommendation). The Opus pass fills the gap this way.

**F15. Integrates on one spec are not serialized** (§2 L80, §4 L250). Cards run in parallel and integrate in completion order, all into the one spec worktree. The base's "touched only by merges, one at a time" did not survive the rename.
*Fix:* one integrate at a time per spec worktree.

**F16. What a scope change does to cards** (§4 L202, L274). After the user re-approves a changed spec, nothing says whether integrated cards stand, whether unintegrated cards resume or are decomposed again, or whether card texts change. L274 applies the base's pipeline-level restart (reset to `last_gate_commit`, fresh tests) to "the card" and updates "the root". TEMPLATES R8 is silent, and so are both passes, so this needs a ruling.

**F17. Wait-class preemption must give up the lease** (§5 L316). For urgent work to swap the GPU, holding the patient jobs has to release their lease, or fleetd's shared X4 lease on that model. L316 says "holds the patient attempts at once" without X3's lease flag.
*Fix:* say which lease is released.

## E. Pre-pivot wording kept

**F18.**
- L238: "The hub validates nothing now."
- L318, the holds bullet, keeps the pre-ESA swap reasoning ("no grace timer is needed", holding after the tool as a later refinement) and holds Anthropic agents, which never use the GPU. ESA-2026-10-17 §6 says this bullet is to be rewritten on the lease basis.
- L329: "Nothing is proxied", although ESA's per-job model proxy exists (say no tool call is proxied). Also "parks between turns", although an ESA job waits inside its `ask_parent` call.
- L415: "a replacement from the handoff (X10) at the context threshold" describes ESA's relay. X10 is for restarting after fleetd stops or a parked job is lost.
- L456: `api: anthropic` and `quirks{}` on the local endpoint. fleetd speaks no API to it any more, and thinking levels live in ESA profiles.
- L528: "image input … through llama-server's Anthropic route". Local workers now go through pi on `openai-completions`.
- L367 and L490: remote endpoint keys arrive "through the environment like the token". Other endpoints come through ESA, whose config owns their keys.

## F. Order

**F19.** §16 step 2 builds the Anthropic launcher (L541), but step 3 only then runs the S1–S8 spike it depends on (L542, L516).
*Fix:* run the spike at the start of step 2.

## G. One term, one meaning

**F20.**
- "never gates" (L199, card scoping) and "the human gate" (L394, parcel import) use "gate" outside its §0 meaning.
- "his work is being parked" (L319): HOUSEHOLD R4 itself notes this is a hold. That is fine as message copy, but the design text should not paraphrase it as a park.
- "A clean merge whose unit tests fail" (L254) means git's merge, not the fleet act.
- The new §0 term **wait** (L23, a pacing delay) collides with wait class, max wait and "a check by `external` is a wait" (L163).
- §0 defines **profile** as ESA's, but the pass also uses "platform profile" (L225) and image profiles (L307, L459).
- "steering" means both the `local_equivalent` substitution (§5) and a person's steer check (L225, `/fleet steer`).

## H. Small omissions

**F21.**
- Card scoping loses "or renames" (L199; TEMPLATES R23(4)).
- The QA runner is called "a local type" (L204, §17 (j)), but TEMPLATES says "an agent type".
- The audiobook outline drops "direct ACX submission is out while ACX requires human narration" (L225; TEMPLATES R22).
- The image tenant rule (a base checkpoint change counts as a swap, a LoRA change is cheap; TEMPLATES R21) is missing.
- §15 lacks the `priority: "now"` / `interrupt` re-check that §13 L503 says is due, and PIVOT P6 (trim SPIKE.md §1–2 or keep it as history).
- §13 lacks "without the isolation flags a `-p` run loads every claude.ai MCP connector".
- The issue-chat launch line (L446–448) inlines its arguments in `script -c '…'`, although the text says a launcher reads them from files. The spike moved to that launcher precisely to avoid shell quoting.

## I. Source problems the pass carries without flagging

**F22.**
- HOUSEHOLD R3's patient cap subtracts one from `max_parallel`, which already keeps the free slot. L316's "minus one for the free slot" makes the double count explicit.
- PIVOT R4 and PIVOT §6 disagree on Anthropic egress (F3).
- The "profile" and "steering" overloads (F20) start in TEMPLATES and ESA.

## J. Where this pass is ahead of the Opus pass

Take these into the reconciled document:

- The §0 glossary.
- Issue chats loading the pinned client mod by `--plugin-dir` (L447), and `attach { kind: chat | issue:<id> }` (L402). The Opus pass does not say how an issue chat gets the mod.
- The attempt record keeping the type and template definitions in force, nudges and policy violations (L364).
- Issue chats as their own implementation step, with the second person's account end to end (L544).
- The endpoint-outage rule naming ESA's "router unreachable" case (L278).
- The note on which CLAUDE.md lines change once this replaces DESIGN.md (L556).
- Length: about a quarter shorter.

## K. Agreement

The two passes agree on the following, so none of it needs reconciling: everything the pivots removed; the two backends; a parcel arrival raising a notification with its content withheld until asked; judges getting store records through the exchange dir; dropping Haiku summaries of judge input; per-account tokens and usage windows; an accounts config; the spec branch and spec worktree; the fills for Items 1, 2, 9 and 15 (Item 10 only partly; see F14); the PIVOT-17 P1 launch; and every wake opening an issue chat until P7 is ruled.

**For the reconciliation:** either pass can be the base. This one is shorter and has the glossary; the Opus pass keeps open points open and carries the X1–X12 table inline. Whichever is used: fix F1–F4, move F5–F9 to §15 as proposals unless the user rules on them now, resolve F10–F13, and fill F14, F15 and F17. F16 goes to the user.
