# Templates, 2026-10-12: pipelines as data, the software stack, other domains

Sidecar for the review session to fold into DESIGN.md, after PIVOT-2026-10-11.md: this proposal assumes the pivot, so every Anthropic agent is a sandboxed `claude -p` launched by fleetd. Written from the chat of 2026-10-12, which grew out of the user's thinking after the p3-bench quality benchmarking session. Rulings are labelled R1–R24, open points P1–P16; cite them as written. All sixteen were ruled later the same day; each points to its ruling. Nothing here is in DESIGN.md yet.

## 1. The change

The one hard-coded "phase pipeline" of §4 becomes one template among several, and templates are data in `~/.config/fleet/templates/<name>.json`. A template lists its nodes, what each node's job is (its function, §3), who carries it out, which named artifacts flow between nodes, and which checks can send work back to which nodes. Routing (§4 Routing) stops knowing software steps by name and acts on functions instead. The software process becomes a stack of templates, and other kinds of work (books, reviews of books, audiobooks, images) are further templates on the same mechanics.

```
 chat: requirements, refined with the user
   │  fleet_assign { template: spec, input: requirements }
   ▼
 spec ── draft ─► user approves ─► decompose into cards ─► judge checks cards
   │                                                            │
   │      spawn one `software` pipeline per card, card deps ─► pipeline deps
   │        software: facts → tests ⇄ judge-tests → implement → review ⇄ fix
   │                  → judge-card → integrate into the spec branch
   │                                                            │
   └── join (all cards integrated: card complete, each) ─► land (push + PR, or local build)
          ─► qa (CI build or its own) ─► defects? ── triage ─► new cards (back through decompose)
                                       └─ none ──► merge approval ─► merge (spec complete)
```

Every agent receives and returns citations, not pasted content (R15).

From spec approval on, the stack runs on its own until something needs the user (an escalation that reaches them, a spec change past clarification, a merge approval that is not standing).

## 2. Rulings made in the proposing chat

**R1. Templates are named, kept as data.** `templates/<name>.json`, watched like `agents/`. A template names agent types, never models: types name models (§3), so moving a step to another model is an edit to the type.

**R2. The software process is a stack.** Requirements come from the user in chat and are refined there; they are not a fleet template. The chat assigns them to the `spec` template. Specs come back to the user for approval. Once a spec is approved the rest runs autonomously until it needs the user again. Requirements and spec drafting live in fleetd, which settles pivot R1's open "outside fleetd on SendMessage" option for the spec part; the chat stays free to use SendMessage for anything before `fleet_assign`.

**R3. A work card is the input of one `software` pipeline**: a chunk of work sized for a local model. The pipeline's first node is fact-gathering, so the local models never infer, guess or discover what the code is before writing tests. Steps and their models:

| Node | Function | Agent type's model | Note |
|---|---|---|---|
| facts | produce | Opus class (Anthropic) | read-only; writes the fact sheet (R5) |
| tests | produce | Qwen3.8-Flash-Next | |
| judge-tests | check | Opus class | gate; sends back to `tests` or `facts` (R4) |
| implement | produce | Qwen3.6-35B-A3B or Ornith-1.5-35B | stronger facts and tests let it run on a fast model; Ornith is stronger than A3B, a bit slower, still faster than the rest |
| review | check | Qwen3.8-Flash-Next | the user may move it to a slower, stronger quant |
| fix | revise | Qwen3.8-27B | |
| pre-judge test run | check | script (`merge.json` test command) | as today: red appends `fix` |
| judge-card | check | Opus class | gate; today's judge-phase, renamed (R17) |
| integrate | act | fleetd | into the spec branch (R6) |

Escalation is unchanged: fleetd rules → project judge → Fable → user.

**R4. judge-tests sees the fact sheet and can send back to either node.** Wrong facts make wrong tests that look consistent, so the verdict's send-back names its target (`tests` or `facts`). A send-back to `facts` re-runs tests after it. Both count against `test_rounds`.

**R5. The fact sheet is structured and cited.** Files, signatures, conventions, fixtures and the test command, each item with a `path:line`, so a judge can check it cheaply and a local worker can trust it. Every downstream node of the card (tests, implement, review, fix) gets it in its first turn; it is the card's part of §6 "Minimal context for local workers". A `fleet_ask` from a downstream node is a fact the sheet missed: fleetd counts these per card and the pane shows the rate per fact-gathering type, the same way nudges are shown, so the fact-gathering prompt is what gets tuned.

**R6. One PR per spec.** A spec owns a spec branch, `fleet/spec/<id>`, created from the target branch. Each card's branch is created from the spec branch when the card becomes ready, so it sees the cards integrated before it. After judge-card accepts, fleetd integrates the card branch into the spec branch (today's merge script with the spec branch as its base); a successful integration is "card complete". Integration runs the unit tests only (`merge.json` `unit_test`), not the full suite, which is QA's. A conflict or a red unit-test run goes back to the card whose integration lost, as a conflict list (citations, R15) for a `fix` node; it does not go to the project judge. The conflict list and what the card pipeline does with it are R18.

**R7. Land, QA and merge.** After the join, land does one of two things by project (`merge.json` `land: pr | build`): push the spec branch and open a PR, or run the project's own artifact build. The `qa` template picks up whichever build exists, the PR's CI build or the local one, and tests it. QA runs once per spec, at the join, never per card. Its output is a defect list. The defects are triaged and the ones kept go back through card generation (decompose and check-cards) as new cards, which run `software`, integrate, update the PR or rebuild, and re-run QA, bounded by `rounds.qa` (P4 ruled; triage is R19). A spec with no defects left is ready to merge, and merging it is "spec complete" (a PR merge when the project has PRs). QA passing is required before merge; it never skips. Merge then waits for the user's approval in one of three modes:

- **standing**: a per-project standing approval (`merge.json` `approval: standing`) merges on QA pass with no ask;
- **ahead of time**: `/fleet approve <spec>` (or the chat, or the pane) given at any point before QA passes; merge proceeds on QA pass;
- **report** (the default): fleetd builds a report (spec, cards, judges' notes, QA results, diff summary) and the merge waits in `needs-approval`; the user may ask questions first, which the chat answers from the record (`fleet_status`, `fleet_result`) or by assigning a read-only question task.

**R8. Spec revisions after approval.** A clarification that keeps scope and acceptance is recorded and listed in the merge report. A change to scope or acceptance criteria goes back to the user for re-approval and pauses the spec's cards that have not yet integrated until then.

**R9. Card scoping is guidelines and guardrails, not a calculation.** The aim is tightly scoped changes, not a token limit. The guidelines need work to define (P10). The judge that checks the cards applies them; judge-card notes such as "outside the card's scope" and exhausted review rounds are the feedback for revising them.

**R10. Swap time is logged for analysis.** Currently one capable model is resident at a time. Swaps to 27B and to the fast models are relatively quick; swaps to Flash-Next are slower. The `software` template alternates models (Flash-Next, the fast model, then Flash-Next ⇄ 27B every review round), which the scheduler's batching by model amortises across many cards but not for one or two. fleetd records every swap: model left, model loaded, start and end wall time, the attempts held and waiting. The pane shows a running total and the share of each pipeline's wall time spent on swaps; the log is kept for offline analysis of whether the review ⇄ fix model split is hurting. No routing change for now.

**R11. Anthropic usage is monitored, not newly limited.** At least three Opus-class calls per card (facts, judge-tests, judge-card) plus spec drafting and decomposition. The §5 windows and the pane's usage view are enough; the user adjusts as needed.

**R12. If the target moves after QA passes**, fleetd merges the target into the spec branch and runs QA again before merging. A conflict there goes to the project judge, as §Merge does today, since no single card lost it. (Proposed as a default in the chat; not objected to.)

**R13. Other domains are templates too, using local models where possible**: book authoring from a description with follow-up steering, book reviews, text-to-speech for Audible or a similar platform, and image generation (probably not video). §6 sketches each.

**R14. A PR is merged either way.** fleetd merges it on approval (`gh pr merge`), or the user merges it on the forge and fleetd detects that by polling and treats it as the approval. The user normally asks the fleet to do it. (P3 ruled.)

**R15. Agents exchange citations, not content.** Every agent's input is a list of files with pertinent line ranges, and every agent's output is the same; messages (handoffs, asks, answers, verdict notes, send-backs, conflict lists, defect lists) carry citations too, with short text around them. The aim is that nothing outside an agent spends that agent's context: the agent reads what it judges it needs. fleetd keeps the shared space for the content that git does not hold. Mechanics in §4a.

**R16. Citations are grouped under short prose headers, and project files are read from the worktree.** Each group's header, limited by a word count, tells the receiving agent what its citations are for; file names do the rest. The worktree is already a frozen copy of the project, so the exchange dir holds only one-off files (test results, conflict diffs and the like). Line drift is accepted rather than translated. (P12 and P13 ruled.)

**R17. Names.** A node's routing category is its **function** (produce | check | revise | act | spawn | join). The git acts are **integrate** (card → spec branch), **land** (push + PR, or local build) and **merge** (spec → target, on approval). judge-phase becomes **judge-card**. (P1 ruled.)

**R18. An integrate conflict goes back to the losing card as a conflict list.** fleetd merges the spec branch into the losing card's branch in that card's worktree and leaves the conflict markers in the files, since the losing worktree does not otherwise have the winning card's changes. The conflict list has one group per conflicting file citing the marker ranges, plus the winning card's card text and diff as one-off files in the exchange dir, so the fixer knows what the other side intended. A clean merge whose unit tests fail sends the test report instead. The card then runs fix → review → integrate, skipping the pre-judge test run and judge-card; review asking for changes twice sends the work to judge-card. The fix counts a review round, so a card that keeps losing races escalates. Skipping judge-card is safe enough because integrate's unit tests and the spec's QA both follow; the user leaned this way tentatively, so if QA keeps finding defects introduced by conflict resolutions, the full loop (through judge-card) is the fallback. (P15 ruled.)

**R19. Defects are triaged by a local Flash-Next type**, escalating to the project judge, then Fable. Outcomes: in scope → a card; spec gap → a spec revision under R8, so the user; duplicate → folded into the defect it duplicates; flaky or environment → QA re-run once, kept if it fails again; won't fix → listed in the merge report with the reason. The user does not see the defect list before new cards start; the triage summary goes in the merge report, and a spec gap reaches the user under R8 anyway. (P16 ruled.)

**R20. Cards in parallel, git everywhere, book review first.** Cards with no deps between them run in parallel and integrate in completion order. Every template's workspace is git (a fleet-private repo when the project has none), with large binaries in the artifact dir and a manifest committed. The first non-software template is book review. (P5, P6, P11 ruled.)

**R21. Image generation, TTS and ASR go behind llama-router.** The router project (`~/src/vendor/llama-server-router`, the user's) adds them as GPU tenants, so it stays the one owner of VRAM and swaps; it is a roadmap item there, not fleet work. The audiobook and image templates wait on it. Image input to local models (llama-server's Anthropic route with a vision preset's `mmproj`) is believed to work and stays a §15 check, run when a vision preset is next resident rather than by a swap. Proposed and not objected to: image profiles in config (`images/<name>.json`: base checkpoint, stacked LoRAs with weights, VAE, sampler defaults), named by templates as agent types are; the scheduler counts a base checkpoint change as a swap and a LoRA change as cheap. (P7, P8 ruled.)

**R22. The audiobook template targets a platform profile.** A profile holds the technical spec, disclosure text and file layout; ACX's published numbers (help.acx.com, updated 2026-04-15) are the default quality bar. Direct ACX submission is out while ACX requires human narration unless authorized; distribution stays the user's, and the user is taking the ACX findings to the author they work with. (P9 ruled.)

**R23. Card scoping guidelines, first version.** (1) One observable behaviour change, or one behaviour-neutral refactor, never both. (2) Acceptance the test writer can turn into tests from the fact sheet alone. (3) Within one module boundary where possible; across one only for an interface change with both sides in the card. (4) No unrelated cleanup or renames. (5) Dependencies on other cards stated; no assuming another card's unmerged work. Signals that feed the guidelines, never gates: a replacement session during implement, review rounds exhausted, judge-card notes of work outside the card's scope, a diff touching files the fact sheet never cited (fleetd flags these to judge-card). Work outside the card's scope can be legitimate when implement found something the facts and the tests both missed; judge-card decides whether it is, and a legitimate case also counts against the fact-gathering type's miss rate (R5). (P10 ruled.)

**R24. Non-text citations.** Audio cites `seconds: [[from, to], ...]` in place of `lines`. An image citation is the whole file by default, with an optional `region: [x0, y0, x1, y1]` in fractions of width and height. For a region, fleetd crops into the exchange dir and the manifest names the full image too. A crop is never smaller than the receiving model's minimum input size (`vision.min_px` per model in `endpoints.json`): fleetd grows the box around the region's centre to that size, clamped to the image, and sends the whole image when the image itself is smaller. A generated image carries a sidecar with its profile, prompt and seed. (P14 ruled.)

## 3. Template mechanics

Each node has a **function** and a **performer**.

| Function | What routing does with it |
|---|---|
| produce | runs, then the next node; failure retries under `max_attempts`, then escalates |
| check | ends with accept, send-back (naming a target the template allows), or escalate; a send-back appends the target node and counts the round named by the template; rounds exhausted escalates |
| revise | a produce node that carries a check's notes and loops back to that check |
| act | a mechanical step with side effects (commit, integrate, land, merge, build, upload preparation); no model unless its script runs one (§6) |
| spawn | instantiates a child pipeline of a named template per item of a produced list (cards, chapters), with the list's deps as pipeline deps |
| join | waits until every child of a spawn is closed or cancelled; a child that escalated holds the join |

Performers: an agent type (local or Anthropic), `judge` (project or general, as `judge?` today), `script:<name>`, `user`, or `external:<name>` (a polled outside status, such as a CI run). A check performed by a judge with `commit: true` is a gate, and gates keep their meaning (commits at the gate, §4 Commits and snapshots). A check by `user` is an approval, which can be standing or given ahead of time (R7). A check by `external` is a wait: fleetd polls, and the node has no active time.

Nodes declare named artifacts in and out (`card`, `fact-sheet`, `cards[]`, `build-ref`, `bible`, ...). fleetd stores them in the task's artifact dir (§8) and puts the declared inputs in a node's first turn. Loops are named on the root (`rounds { test: n, review: n, qa: n }`), which replaces the fixed `test_rounds` and `review_rounds` root fields; their defaults stay in `policy.json`.

Any template can be assigned directly. A card assigned straight from chat gets an implicit spec parent holding that one card, already approved, so integrate, land, QA and merge work the same way.

Sketch of `templates/software.json` (shape only; the schema is settled in implementation):

```json
{
  "name": "software",
  "input": "card",
  "workspace": "git",
  "nodes": [
    { "id": "facts", "function": "produce", "by": "fact-gatherer", "out": ["fact-sheet"] },
    { "id": "tests", "function": "produce", "by": "test-writer", "in": ["card", "fact-sheet"] },
    { "id": "judge-tests", "function": "check", "by": "judge", "commit": true,
      "send_back": ["tests", "facts"], "rounds": "test" },
    { "id": "implement", "function": "produce", "by": "implementer", "in": ["card", "fact-sheet"] },
    { "id": "review", "function": "check", "by": "reviewer", "send_back": ["fix"], "rounds": "review" },
    { "id": "fix", "function": "revise", "by": "fixer", "returns_to": "review" },
    { "id": "pre-judge", "function": "check", "by": "script:test", "send_back": ["fix"], "rounds": "review" },
    { "id": "judge-card", "function": "check", "by": "judge", "commit": true,
      "send_back": ["fix"], "rounds": "review" },
    { "id": "integrate", "function": "act", "by": "script:integrate", "on_conflict": "fix" }
  ]
}
```

`spec` and `qa`, in outline:

- **spec**: draft (produce, Opus-class spec writer) → approve (check by user; send-back to draft) → decompose (produce, Opus-class card writer, out `cards[]` with deps) → check-cards (check by judge against the scoping guidelines; send-back to decompose) → spawn `software` per card → join → land (act: PR or build) → spawn `qa` → join → merge approval (check by user, R7 mode) → merge (act).
- **qa**: wait for the PR's CI (check by `external:ci`) or the local build (act), then a QA run (produce, an agent type with the project's QA commands and the full test suite), out a defect list. Back in the spec: triage (R19) → decompose the kept defects into cards → check-cards → spawn → join → land → qa again, bounded by `rounds.qa` (R7).

## 4. Merge, land and the integration branch

Today's per-repo integration branch and the land into the user's checkout are replaced by the spec branch and the three acts above:

| Act | What it does | Approval |
|---|---|---|
| integrate | card branch into the spec branch, unit tests only, in the sandbox; recovery as today's merge script | none; conflict or red → conflict list to the losing card (R6, R18) |
| land | `pr`: push the spec branch, open or update the PR. `build`: run the project's build command, output to the artifact dir as `build-ref` | none |
| merge | `pr`: merge the PR (P3). `build`: today's land mechanics (fast-forward the target in the user's checkout, never a dirty tree, never a non-fast-forward), after the target is merged into the spec branch (R12) | the R7 mode |

A card pipeline closes when it integrates (its worktree, branch and snapshot refs are removed then); a spec pipeline closes when it merges or is cancelled. A pipeline waiting on a check by `user` is not stale: the stale rule (§4 Cleanup) skips it, and the pane shows its age instead.

## 4a. Citations and the exchange dir (R15)

A **citation** is `{ path, lines: [[from, to], ...], rev, note? }`: a file, the pertinent line ranges, the tree it was cited against, and an optional one-line note. Citations travel in **groups**: each group has a short prose header saying what its citations are for, capped by `policy.json`'s `citation_header_words` (40 to start), followed by its citations. A citation list is one or more groups, and it is what goes in and out of every agent (R16).

- **In.** A session's first turn carries the groups as a manifest: headers, then for each citation the file name, ranges, note and line count, never the content. Header and file names are what let the agent decide what to read; reading is its call.
- **Project files are read in the worktree.** A pipeline's worktree is already a frozen copy of the project at its branch, so a citation of a project file (code, tests, docs, a book's chapters and bible under P6) is a worktree-relative path, read there with Read. fleetd copies nothing for it.
- **The exchange dir is for one-off files only**: things git will not hold, such as a test report, an integrate conflict diff, a QA run's logs, the diff between two attempts that a judge is shown. fleetd copies them into the session's **exchange dir**, mounted read-only in the sandbox at a fixed path, and cites them there.
- **No translation.** Line numbers can drift when a file is edited after it was cited (a fact sheet cited at the card's start and read by `fix` after implement). The header, the file name and the note carry enough to find the place again, so fleetd does not map ranges. It does check, at delivery, whether the cited file's blob changed since `rev`, and marks the citation "changed since cited" in the manifest; that costs one hash comparison per file. (P12 ruled moot.)
- **Out.** `fleet_handoff`, `fleet_ask`, `fleet_answer`, `fleet_verdict` and `fleet_escalate` gain `citations` (groups). The agent cites worktree-relative paths, or a one-off file it wrote to its artifact dir, which fleetd copies to the receiver's exchange dir. fleetd pins `rev` to the tree it snapshots at that call, and validates every group from the wire hook (header within the word cap, file exists in that tree, ranges in bounds), denying a call that fails with a reason naming what failed, so the agent corrects it in its own turn without a socket.
- **Who uses it.** The fact sheet (R5) is a citation list with a short claim per item. Judges' send-back notes, review findings, the integrate conflict list and the QA defect list all cite. A book chapter's brief cites the bible and earlier chapters the same way.
- The oversized-result rule (§7) stays: it guards the agent's own tool calls, and this guards what others hand it.

## 5. Naming

DESIGN.md wants one term, one meaning. Proposed:

- **template**: a named definition in `templates/`. Already used with this meaning.
- **pipeline**: one instance of a template, rooted at its root task. Pipelines now nest (a spec's card pipelines are its children).
- **card** (work card): the input of a `software` pipeline. New; no clash.
- **function**: produce | check | revise | act | spawn | join. New in the docs; "role" is taken (§3, and the mod's roles) and "kind" is the task field. In fleetd's code it is a property (`node.function`, legal in JS); locals use `fn`, since `function` is a reserved word.
- **integrate / land / merge**: card → spec branch / push + PR or build / spec → target on approval. "merge" today means what becomes integrate, and "land" today means what becomes merge; both need rewriting everywhere (R17).
- **card complete / spec complete**: the user's names for a card's successful integrate and a spec's merge. Status words, not acts.
- **citation**: `{ path, lines, rev, note? }` (§4a); a **group** is citations under one header. "ref" is taken by git refs (`refs/fleet/...`), and "span" by the budget windows' `span_s`.
- **exchange dir**: a session's read-only mount of cited one-off files. New; no clash.
- **defect list**: QA's output; triage turns the kept defects into cards.
- **gate** keeps its meaning: a judge check with a commit. QA is a check that merge requires, not a gate.
- **phase** leaves the pipeline vocabulary: "phase pipeline" becomes the `software` template, and judge-phase becomes judge-card (R17). "phase" stays only for the router's per-instance phase in §5.

## 6. Other domains

Each sketch reuses the software shape where it fits: gather the context a local model must not guess, produce, check locally, revise, judge, finalize.

- **book** (from a description, with follow-up steering): outline (produce, Opus class or Fable) → approve (user) → bible (produce: characters, setting, style, continuity facts) → spawn `chapter` per outline entry, each depending on the previous one for continuity → join → assemble (act) → read-through (check, judge) → steer (check by user: notes become revise nodes on named chapters, or an outline change, which follows R8). `chapter`: brief (produce, Opus class, from the bible and the previous chapters' summaries; the fact sheet's counterpart) → draft (local) → review (local) ⇄ revise (local) → judge → bible update (produce: new continuity facts) → integrate. Steering keeps a book pipeline open for a long time, which is why the stale rule skips user checks (§4).
- **book review**: split the manuscript (act, script) → spawn one notes pipeline per chapter (local) → join → write the review (produce, Flash-Next or Opus class) → check (judge). Text only, no new GPU tenants.
- **audiobook** (text to speech for Audible or similar): prepare the narration script (produce, local: chapter split, speaker tags, a pronunciation lexicon) → approve the lexicon (user) → spawn per chapter: synthesise (act, `script:tts`) → technical checks (check, script: loudness, peaks, noise floor, format, head and tail room tone, against the platform's current spec) → transcript round-trip (act, `script:asr`, then a diff against the text for skips and mispronunciations) → verdict (check, local) with send-back to synthesise → join → assemble with credits and the retail sample (act) → approve (user). Uploading to the platform is always the user's. Before building this, check the platform's current policy on synthetic narration; ACX has historically required human narration, with AI narration offered through Audible's own programmes (P9).
- **image**: brief → prompts (produce, local) → generate N (act, `script:image`) → vision check (check: Qwen3.8-27B has image input, or Opus class) → pick (check by user) → finalize (act: upscale, export).

What these add to the mechanics: model-running scripts (TTS, ASR, diffusion) that are GPU tenants (P7); non-git outputs (P6); image input through the local endpoint (P8); long-lived pipelines with steering (above). Spawn, join, artifacts and user checks are all already needed by the software stack.

## 7. DESIGN.md change set, by section

- **§1**: the fleet runs templates; software is the first set, other domains follow (R13).
- **§2**: work isolation: one worktree per card pipeline, branched from the spec branch; the spec branch replaces the per-repo integration branch.
- **§3**: roles table gains the Anthropic producer types (fact-gatherer, spec writer, card writer; read-only, so pivot P2's writable-worker question stays open); the user as a check performer. The characterization table gains Ornith-1.5-35B (stronger than A3B, slower, faster than the rest) and the per-node model choices of R3; it records that one capable model is resident at a time and swaps to Flash-Next are the slow ones.
- **§4**: Record: `kind` becomes the template's node id, plus `template`, `function`, parent pipeline, `rounds {}` on the root, the card and artifacts in and out. Phase pipeline → Templates (§1–§3 here). Routing by function. Commits at gates unchanged. Merge → Integrate; Land → Land, QA and Merge (§4 here); Cleanup per pipeline level and the stale exemption; Escalation defaults name `rounds.*`.
- **§5**: swap log and the pane's swap share (R10); non-LLM GPU tenants once P7 is ruled.
- **§6**: the sandbox gains the read-only exchange dir mount (§4a); the wire hook validates citations on `fleet_*` calls. "Minimal context for local workers": the first turn carries a citation manifest, not content.
- **§7**: handoffs carry citations; a replacement session's first turn gets the handoff's manifest.
- **§9**: `/fleet approve <spec>` ahead of time; the merge report view; `/fleet steer <pipeline> <notes>` for the steering check; `/fleet land` goes.
- **§10**: `fleet_assign { template | task, input, ... }` replaces `kind: feature | task`; `fleet_verdict` send-back gains `target`; `citations[]` on `fleet_handoff`, `fleet_ask`, `fleet_answer`, `fleet_verdict` and `fleet_escalate` (R15); a fact-sheet tool for the fact-gatherer (or its handoff carries it; implementation's call).
- **§12**: `templates/`; `images/` profiles (R21) and per-model `vision.min_px` in `endpoints.json` (R24), both with the image template; `merge.json` gains `unit_test` (integrate's command; the full suite is QA's), `land: pr | build`, the build command, the remote and CI check names, `approval: standing | report`; `policy.json` round defaults become `rounds.*` with `qa`, and it gains `citation_header_words`.
- **§12b**: "spec drafting support" largely moves into v1 as the `spec` template; non-software templates are listed as later phase.
- **§15**: the image-input check (R21). llama-router's new backends are tracked in that project, not here.
- **§16**: the template engine (functions, spawn and join, artifacts, user and external checks) in step 1; the `spec`, `software` and `qa` templates and the integrate, land and merge acts in step 2; the end-to-end step runs one spec with two cards.

## 8. Open points for ruling

- **P1. Names.** Ruled: R17.
- **P2. Where QA sits.** Ruled: QA runs at the spec level and gates the spec's merge (spec complete); integrate (card complete) runs unit tests only. See R6, R7.
- **P3. Merging a PR.** Ruled: either way, R14.
- **P4. QA failures.** Ruled: a defect list, triaged, back through card generation, R7. Whether a conflict `fix` counts a review round: yes, R18.
- **P5. Cards' order.** Ruled: R20.
- **P6. Workspace for non-software templates.** Ruled: R20.
- **P7. TTS, ASR and image-generation engines.** Ruled: R21.
- **P8. Images in and out.** Ruled: R21; the image-input check stays a §15 item.
- **P9. Audiobook platform policy.** Ruled: R22.
- **P10. Card scoping guidelines.** Ruled: R23.
- **P11. First non-software template.** Ruled: R20.
- **P12. Citation drift.** Ruled moot: no translation, a "changed since cited" mark only, R16.
- **P13. Manifest only, or small slices inline.** Ruled: manifest only, with word-capped group headers, R16. Turns per task are still worth watching, since each Read on a local model is a round trip.
- **P14. Non-text citations.** Ruled: R24.
- **P15. Integrate conflict list.** Ruled: R18.
- **P16. Defect triage.** Ruled: R19.
