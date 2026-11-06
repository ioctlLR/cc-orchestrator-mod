# Step 3 plan: the Anthropic agent types end to end

Agent-only document (no human section, per `~/.claude/user-memory/project-docs-format.md`). The owner's view of progress is BUILD-STATUS.md.
What changed: created 2026-11-05 09:49 -06:00 by the step 3 planning subagent.

## Orchestrator digest

Scope: DESIGN §16 step 3, "judge, Fable, Haiku and the producers (fact-gatherer, spec writer, card writer), with a real verdict replacing step 2's fixed one". In: the project judge at its three checks (judge-tests, judge-card, check-cards) and on the ladder's judge rung; Fable on its rung; Haiku for terminal-chat digests and the agent-type choice under steering; the fact-gatherer, spec writer and card writer, each with its output route; their system prompts and skills; the step-2 follow-ups G469 and G470 the live runs depend on. Out: step 5's Haiku work (the project choice for a `fleet_assign` with no project, inbox-item digests, D-P8's notices), the general judge's own launch (G491: nothing creates a project-less task before step 5), writable Anthropic types (A-P2), MCP for Anthropic types (G457 stands), D-P7 (requirements instead of specs: open, nothing here assumes it).

Already built in step 2 and not re-planned: the sandboxed launcher and its token pipe (4a), the stream reader (4b), the fake `claude` (4c), the control-protocol host (4e), tokens (4f), usage and pacing (4g), `ClaudeBackend` (4h), `haiku()` (4i), the mod's agent role (4j), the wiring (4k), and `test/live/exit-run-anthropic.live.test.ts` as the end-to-end seam (4l). **The step ends** when that run's successor (3l, L1) passes with config.example's own models and prompts: a real Opus fact-gatherer writes a fact sheet the gate validates, the FakeRouter test-writer writes tests from it, and a real Opus judge-tests records a verdict on them that reaches a gate commit.

**Sub-items** (who: T = test-writer, I = implementer; C = Claude subagent; `impl` = local `implement`):

| # | What | T / I | Needs |
|---|---|---|---|
| 3a | G470: a `<config>/scripted/<type>.json` wins over a token under `--dev` (Gap A); evidence captures `<seq>.prompt.md` (Gap B) | C / C | nothing |
| 3b | G469 (a)–(d), (f): api backoff per probe round, the loop's missing token tests, the `anthropic-mcp` issue closing itself, `status` showing Anthropic downs, `engineerOf` in `config/` | C / C + `impl` ((f)) | nothing |
| 3c | Producer output: read-only Claude types may Write/Edit inside their own artifact dir only; a handoff is checked against the node's declared `out` (cards[] parsed and validated before it is allowed) | C / C | nothing |
| 3d | Cards at the spawn: each card's files copied from the card writer's artifact dir into its card root's, citations rewritten | C / C | nothing |
| 3e | Mod: `fleet_verdict` gains `user_only` (DESIGN §4 Escalation); the repo-root schema test follows | C / C | nothing |
| 3f | Role and rung first turns: fleetd's role line for every Anthropic task; a rung node's question or escalation, its citations and the asker's inputs | C / C | nothing |
| 3g | Gate inputs: the diff base, a green pre-judge report as `test-report`, judge-card's out-of-scope files and executable-config list | C / C + `impl` (test-run) | nothing |
| 3h | Revisions: decompose in a revision round sees the existing cards; its `delta.json` becomes the engine's `delta` event; a reviser's `revised` file | C / C | nothing |
| 3i | Haiku chooser: `ports.chooser` over `haiku()`, bounded, with §10's validation and first-candidate fallback | C / `impl` | nothing |
| 3j | Haiku digests: a digester that pre-renders off the poll path; the plain renderer as fallback | C / C + `impl` (input assembler) | nothing |
| 3k | Prompts, skills and agent types: judge, Fable, fact-gatherer, spec writer, card writer, Haiku; `skills/card-scoping.md`; `review.md` fixed; wiring tests on the fake | C / C | owner read (optional) |
| 3l | Live runs: L1 the successor exit run (Opus facts + Opus judge), L2 spec → check-cards → spawn, L3 one Fable rung, L4 Haiku chooser and digest | C / orchestrator runs | the token (O1, done); the owner's go-ahead to spend (table in §3) |

**Dependency graph** (→ = must finish first; §4 has the edges):
```
3a → 3b                     3c → 3d → 3h          3f → 3g → 3h          3c → 3g
3i → 3j (wire.ts)           3c, 3e, 3f → 3k       everything → 3l
```

**Parallel groups** (disjoint files inside a group): R0: 3a, 3c, 3e, 3f, 3i. R1: 3b (after 3a), 3d (after 3c), 3g (after 3f, 3c), 3j (after 3i). R2: 3h, 3k. R3: 3l. Critical path: 3f → 3g → 3k → 3l (L1). 3h and L2's spawn leg wait on 3d; L1 does not.

**Process:** BUILD-STATUS "Process" exactly (test-writer → test review → implementer → implementation review → final review → commits by path; 3 tries, then Fable). Vocabulary: DESIGN §0. Gaps: §6, G471–G510. Every unit test uses the fake `claude` (4c) and the fake token `sk-ant-oat01-FAKE-test-token`; nothing outside `test/live/` touches the real API. Run fleetd's tests with `PATH=/usr/bin:$PATH`.

**Local models:** ESA works again (BUILD-STATUS, 2026-11-05: pi ran in its sandbox; vendored at 78a8056). Use `implement` only where §5 says: small typed modules with failing tests committed and a stub in place. Local jobs get no token, real or fake-from-file, and run no `claude`, `bwrap` or network test.

**Needs the owner:** nothing blocks the build. The live runs spend the owner's subscription usage (§3 3l's table, about $3 to $4 of API-equivalent per full pass, Fable's run gated separately); the orchestrator asks once before the first Opus or Fable run. The prompts (3k) are judgement: the owner may read them before L1; the build does not wait. Owner decisions at BUILD-STATUS's top that this step touches, unresolved here: **G174** and **G194** (the first gate commits after a real judge's accept can carry files a script run or a bootstrap left untracked; L1 will show whether any appear), **G204** (the analogous question for producers: 3c lets a Claude producer write its own output files, as G204 lets a local worker write its own `handoff.md`). Not touched: G148, REMOTE-HELPER decision 5, G161 (L2 writes its own `merge.json`), G227, G385, G428 (read-only types never ask). G449 (Haiku's line without the mod, "for the owner") is used as built.

<!-- agents: read the whole file. -->

## 0. Facts found while planning (load-bearing)

- **A Claude producer can write nothing today.** `ClaudeBackend` sets `readOnly: true` for every Claude type (`fleetd/src/anthropic/backend.ts:449`, G11), and `writeOutcome` denies every write of a read-only context before the artifact-dir allow is reached (`fleetd/src/policy/evaluate.ts:232` before `:250`). Yet `buildLine` binds the artifact dir writable (`fleetd/src/anthropic/launch.ts:279`; worktree read-only `:273`, exchange dir read-only `:275`), and `config.example/agents/{fact-gatherer,spec-writer,card-writer}.json` list `Write`. DESIGN §3: the producers "write only their output artifacts". 3c.
- **The fact sheet needs no file.** A first turn cites a holder's handoff citations when the holder wrote no artifact file of that name (`fleetd/src/exchange/first-turn.ts:137-141`), and DESIGN §4 defines the fact sheet as a citation list with a short claim per item. The live exit run passed on exactly this path (its `FACTS_PROMPT`, `fleetd/test/live/exit-run-anthropic.live.test.ts:88-95`). A node with a declared `out` must hand off with citations (`fleetd/src/policy/gate.ts:301`, `required: task.out_artifacts.length > 0`).
- **`cards[]` must be a file.** The spawn reads the list from the latest done holder's artifact dir (`fleetd/src/templates/engine.ts:850-855`) as `<tasks>/<task>/artifacts/cards.json` (`fleetd/src/ports/artifacts.ts:48-53`), parsed by `parseSpawnItems` (`fleetd/src/templates/artifacts.ts`, `[{ input, deps? }]`, deps indices of earlier items). Only `DiskArtifacts.writeArtifact` (fleetd) writes artifact files today; a bad list is found only at the spawn (`spawn-input` escalation, `fleetd/src/templates/plain.ts:142-147`).
- **A card's citations of the card writer's files would be dropped.** The spawn writes each item's `input` on the child root as its `card` (`engine.ts:724`). At the test writer's first turn the holder is the card root, and `deliverCitations` copies only citations under the *sender's* artifact dir; any other absolute path is listed undelivered (`fleetd/src/exchange/dirs.ts:8-13`). 3d.
- **Nothing emits the `delta` event.** `planDelta` handles `{ kind: 'delta', root, delta: CardDelta }` (`fleetd/src/templates/delta.ts:52`, `engine.ts:71-78`), and `complete()` moves a revision round to phase `delta` after check-cards accepts with cards already spawned (`fleetd/src/templates/routing.ts:187`), but no code outside `templates/` creates the event. 3h.
- **A reviser cannot write its revised file.** §4 Revisions: "The reviser writes the revised card or spec to its artifact dir and returns `fleet_verdict { decision: spec-revision, revised, … }`". The revisers are the judge and Fable (rungs), whose types have no `Write` (`config.example/agents/{judge,fable}.json`). 3c, 3k, G472.
- **Rung first turns carry no question or trigger.** A rung node is `@question` or `@escalation`, fn `check`, with only a `trigger` link to its record (`fleetd/src/templates/ladder.ts:6-9`); performers come from `rungPerformer` (`fleetd/src/templates/plan.ts:138-143`: judge → `{ kind: 'judge' }`, fable → type `fable`); every judge runs as type `judge` (`fleetd/src/scheduler/loop.ts:406`, G395). `buildFirstTurn` renders only `in_artifacts`, send-back notes and the task's own handoff (`first-turn.ts:121-161`), so a judge launched on a question today sees neither the question nor its citations. `fleet_answer` routing back to the asker is built (`backend.ts:740-753`), and so are a rung's accept, send-back and escalate (`ladder.ts:127-133`). 3f.
- **A judge cannot mark an escalation user-only.** The mod's `fleet_verdict` schema has no `user_only` and `additionalProperties: false` (`mod/hooks/lib/agent-schemas.ts:80-104`), while the engine's verdict carries it (`fleetd/src/templates/engine.ts:61`), `ClaudeBackend` reads it, and the ladder routes on it (`ladder.ts:33`, `:132`). 3e.
- **Judge-card's inputs are thin.** On green, the pre-judge returns its report from 6a's `reports/` log and writes no `test-report` artifact (`fleetd/src/runners/test-run.ts:111`; only red writes a one-off, `:112`), so judge-card's declared input `test-report` (`config.example/templates/software.json`) reaches it as "no citations". The first turn names no diff base, and "review findings, a red run's report and conflict groups are not yet" quoted (`first-turn.ts:24-26`). DESIGN §4 asks fleetd to flag files the fact sheet never cited to judge-card and §4 Bootstrap to list executable-config changes to the gate's judge. 3g.
- **The digest renderer is synchronous inside the poll's transaction.** `WakeQueue.poll` runs in `store.tx` and calls `render(changes)` synchronously (`fleetd/src/wakes/queue.ts:36-68`); the client mod's `$.http.fetch` gives up at 30 s (DESIGN §13) and `haiku()` defaults to 60 s. `render.ts:1-2` says step 3's Haiku renderer "replaces only this file": not possible for an async model call. 3j.
- **The chooser is awaited inside the scheduler's tick.** `loop.ts:387` awaits `engine.prepareClaim`, which awaits `ports.chooseType` (`engine.ts:238`, `:384`); `ports.chooser` is `FirstCandidate` (`fleetd/src/ports/fleet-ports.ts:86-93`). Candidates come from `local_equivalent`, a string or a list (`fleetd/src/templates/routing.ts:22-26`; schema `fleetd/src/config/schemas.ts:96`, G25); only a list reaches the chooser, and no `config.example` type declares `local_equivalent` at all, so the Haiku choice is unreachable with the example config. 3i is wiring plus its fallback, tested on the fake; L4 drives it with a test config.
- **`haiku()` is wired and never called.** `parts.haikuDeps` is bound in `fleetd/src/daemon/wire.ts:421-422` "for step 3"; `haiku()` ignores `agents/haiku.json`'s `system_prompt_file` and takes the caller's `system` (`fleetd/src/anthropic/haiku.ts:158`; STEP-2-PLAN §4's 4i note).
- **The live world rewrites the config it is meant to test.** `anthropicConfig` sets every Anthropic type to `haiku`, drops `effort` and `skills`, and overwrites `prompts/judge.md` and `prompts/fact-gatherer.md` with scripted test prompts (`fleetd/test/integration/exit-run-world.ts:85-96`). L1 needs an option that keeps config.example's models, prompts and skills.
- **With a token, `--dev` never reaches the scripted backend.** `#launchAnthropic` takes `ClaudeBackend` whenever the account has a token and only otherwise `ScriptedBackend` (`fleetd/src/scheduler/loop.ts:558-588`). G470 Gap A.
- **Project-less tasks cannot launch.** `launchSpec` throws "has no project, so no worktree to run in" (`wire.ts:505`), and `task.judge` (`project | general`) is never read at launch. G491.
- **Stale prose.** `config.example/skills/review.md` (declared by `judge.json`) says "run them where you hold a shell"; judges hold no Bash. The current prompts are one-line placeholders (`config.example/prompts/*.md`). 3k.
- **The stubs a type gets** follow the task's function: `check` → `fleet_verdict`, `fleet_answer`, `fleet_escalate`; otherwise `fleet_handoff`, `fleet_ask`, `fleet_escalate`; plus the git tools with `type.git` (`launch.ts:37-42`, `:105-110`, `backend.ts:182`). Rung nodes are fn `check`, so a Fable or judge rung gets the check set.
- **The mod reads `status` loosely** (`mod/hooks/client/wakes.ts:118-127`, an optional-field type, no strict schema), so 3b (d)'s new `anthropic` field breaks no chat. A spec's `approve` node is answered by the socket's `approve { check }` (`fleetd/src/socket/handlers/approve.ts:3`, `:49-50`).
- **Prices** (claude-api skill, cached 2026-10-06), used for the live estimates: Opus 5.5 $4 / $20 per MTok in / out, cache reads $0.20; Haiku 5.5 $0.10 / $0.50; Fable 5.1 $10 / $50, cache reads $0.25. On a `setup-token` subscription the real cost is usage-window weight (G437); `costUSD` is a stand-in (G466 (4)).

## 1. Layout and seams

```
fleetd/src/
  policy/      evaluate.ts (3c: artifact-dir writes for read-only claude types)   gate.ts (3c: out-artifact check)
  templates/   cards.ts (3c, new: the cards[] and delta validators)   engine.ts (3d spawn `from`, 3h deliver-delta op)
               routing.ts (3h: the op at phase 'delta')               plan.ts (3h: Op)
  ports/       artifacts.ts (3d: writeArtifact's `from`)   haiku-chooser.ts (3i, new)   fleet-ports.ts (3h: delta port)
  exchange/    role.ts (3f, new: role lines, rung sections)   first-turn.ts (3f, 3g, 3h)   gate-inputs.ts (3g, new)
  runners/     test-run.ts (3g: green report as test-report)   evidence.ts (3a: prompt files)
  wakes/       digester.ts (3j, new)   digest-input.ts (3j, new)   queue.ts (3j: prepared digests)   render.ts (header only)
  scheduler/   loop.ts (3a, 3b)
  anthropic/   down.ts (3b (a))   haiku.ts (unchanged; called by 3i, 3j)
  config/      engineer.ts (3b (f), new)
  socket/handlers/ status.ts (3b (d))
  daemon/      wire.ts (3i, then 3j)
mod/hooks/lib/agent-schemas.ts (3e)
config.example/ prompts/*.md agents/*.json skills/{review,card-scoping}.md (3k)
fleetd/test/ live/{exit-run-opus,spec-run,fable-rung}.live.test.ts, live/anthropic.live.test.ts (L4 added) (3l)
```

- **Output routes, one rule each** (G471–G475). A producer's output is its `fleet_handoff`'s citations. A file it needs to write (a spec draft, a card's text, `cards.json`, `delta.json`, a reviser's revised spec) goes in its own artifact dir through the engine's `Write`/`Edit`, which the policy allows there and nowhere else (3c). A declared list output (`cards[]`) is the file `<name>.json`; it is parsed and validated at the handoff's pre-tool check, so a bad list is denied in the writer's own turn (DESIGN §6 Prose and guards: an earlier check when failure is late and costly). Once the outcome is recorded every further call is denied (G435), so the validated file cannot change before the process ends.
- **Role text is fleetd's, not the prompt's** (G477). Each Anthropic type has one stable system prompt (cached prefix, DESIGN §6 Minimal context); what differs per call (which check, which send-back targets the template allows, a rung's question) is fleetd's own first-turn text, outside the data fences.
- **Haiku stays off every request path** (G485, G487). The chooser has a short bound and a fallback; digests are prepared ahead of the poll and the poll never waits on a model.
- **Shared files** (sequence these, never in parallel): `exchange/first-turn.ts` (3f, then 3g, then 3h); `templates/engine.ts` (3d, then 3h); `scheduler/loop.ts` (3a, then 3b); `daemon/wire.ts` (3i, then 3j); `policy/gate.ts` and `anthropic/backend.ts` (3c only); `config/{types,schemas}.ts` (3c, then 3j). The orchestrator commits by path.

## 2. Interface sketches

A test-writer may rely on these; an implementer may add, not change, without updating this section.

```ts
// 3c (policy/evaluate.ts): writeOutcome, for ctx.readOnly
//   ctx.backend === 'claude' && the type holds the tool && every path's realpath is inside ctx.task.artifactDir → allowed (no ask);
//   anything else → deny 'write.read-only' (unchanged reason). NotebookEdit stays denied. The invariants (.gitignore) still run first.

// 3c (templates/cards.ts)
export interface CardItem { input: CitationGroup[]; deps?: number[] }
export type CardsCheck = { ok: true; items: CardItem[] } | { ok: false; reason: string };
export function checkCards(value: unknown, validate: (g: CitationGroup[]) => { ok: true } | { ok: false; reason: string }): CardsCheck;
  // parseSpawnItems' shape, plus: at least one item; each input a citation list that validates (header words, files in the tree,
  // ranges); each card's first group cites one file in the writer's artifact dir whole (G475); at most policy.max_cards items (G475).
export function checkDelta(value: unknown, validate: …): { ok: true; delta: CardDelta } | { ok: false; reason: string };   // 3h

// 3c (policy/gate.ts): in #resultTool, after the citation check, for fleet_handoff with outcome 'done' on a task whose
//   out_artifacts holds a '[]' name: readArtifact(task, name) → checkCards (or checkDelta in a revision round, 3h);
//   a failure denies with rule 'gate.out-artifact' and the reason. New RuleId 'gate.out-artifact'.

// 3d (ports/artifacts.ts)
writeArtifact(task: TaskRow, name: string, value: unknown, key?: number, o?: { from?: TaskId }): void;
  // with `from`: every citation under from's artifact dir is copied into task's artifact dir (dirs.ts' copy rules: no link,
  // FIFO or over-cap file) and its path rewritten; a citation that cannot be copied fails the write (the spawn escalates).

// 3f (exchange/role.ts)
export function roleLines(i: { task: TaskRow; node?: NodeDef; type: AgentType; rung?: Rung }): string[];
  // fleetd's words: "You are <the gate judge-tests | the judge rung for a question | …> of pipeline N", the decisions that apply,
  // the send-back targets the node allows, the tool that ends the turn. Never data from a worker.
export function rungSection(d: { store: Store; deliver: … }, task: TaskRow): Section | undefined;
  // @question: the question (fenced), its citations delivered from the asker; the asker's own inputs and latest handoff.
  // @escalation: the trigger kind and reason (fenced), the escalate call's citations, the escalated task's inputs, handoff and
  // send-back history (notes), rounds used per counter.

// 3g (exchange/gate-inputs.ts)
export function gateInputs(d: { store; git; config }, task: TaskRow): { lines: string[]; groups: CitationGroup[] };
  // diff base: the root's last_gate_commit (else the branch start) and the head to compare (the latest snapshot ref of the
  // node's producing attempt); judge-card: paths changed but not cited by the fact sheet, executable-config paths changed.

// 3i (ports/haiku-chooser.ts)
export class HaikuChooser implements ChooserPort {
  constructor(d: { call: typeof haiku; deps: HaikuDeps; config: () => FleetConfig; store: Store; meter: Pick<AnthropicMeter, 'level'>;
    systemHead: () => string /* agents/haiku.json's prompt */; timeoutMs?: number /* G485: 20000 */ });
}

// 3j (wakes/digester.ts, wakes/digest-input.ts)
export function digestInput(i: { changes: readonly DigestChange[]; store: Store; budgetTokens: number }): { user: string };
export class Digester {
  constructor(d: { store; call: typeof haiku; deps: HaikuDeps; config; clock; meter; systemHead: () => string });
  tick(): Promise<void>;                     // prepares what is due (G487); never throws
  take(account: AccountName, project: ProjectKey | null, through: number): { text: string } | undefined;   // sync, for poll
}
// WakeQueue's Renderer becomes (changes, key: { account, project }) => RenderedDigest | null | 'wait';
//   'wait' leaves the changes pending this poll (a Haiku text is being prepared and the plain deadline has not passed).

// 3h (templates/plan.ts): Op { op: 'deliver-delta'; spec: TaskId; from: TaskId }   an effect: the port reads `from`'s delta
//   artifact, checks it (checkDelta + deltaRefusal) and hands the engine { kind: 'delta' }; a refusal escalates the spec root
//   with trigger { kind: 'delta-invalid', reason } at the judge rung (G483).
```

## 3. Sub-items

Rules for every sub-item: the token appears in no argv, log line, fixture or store row (step 2's item-4 rules stand); every new rule id joins `evaluate.ts`'s `RuleId` list; worker text in a first turn sits inside the data fences (`first-turn.ts` DATA_OPEN/DATA_CLOSE); a new deny says what to do instead.

**3a. G470.** Files: `src/scheduler/loop.ts` (`#launchAnthropic`), `src/runners/evidence.ts`, `test/scheduler/loop-anthropic.test.ts` (extended), `test/runners/evidence-claude.test.ts` (the pinned assertion flipped). Depends on nothing. Claude.
- Gap A: under `--dev`, a task whose type has `<config>/scripted/<type>.json` listing its node goes to `ScriptedBackend` before the token branch; a file that does not list the node leaves the token path as today; without `--dev` the file is ignored (G501) [G470; G54].
- Gap B: evidence captures each session's `<seq>.prompt.md` beside its transcript (gzip, as transcripts), never as a skip; the test asserts it is captured and that no other config-dir file is (G502) [DESIGN §4 Evidence].
- Then the existing `exit-run.int.test.ts` and the step-2 live exit run keep passing (the latter's facts may go back to scripted).

**3b. G469 follow-ups.** Files: `src/anthropic/down.ts` + `test/anthropic/down.test.ts` (D1 changed), `src/scheduler/loop.ts` + `test/scheduler/loop-anthropic.test.ts`, `src/config/engineer.ts` (new) with its three callers, `src/socket/handlers/status.ts` + its test. Depends on 3a (loop.ts). Claude; `implement` for (f).
- (a) the api backoff steps once per probe round, not per report (G498); (b) loop tests for a present-but-refused token file's reason and for the unconfigured-account cap suppression; (c) the `anthropic-mcp:<type>` issue resolves itself once the type no longer declares `mcp` (G499); (d) `status` lists each Anthropic account's down kind and reason, `until` as a time or "until a restart or a later event", never a serialised `Infinity` (G500); (f) `engineerOf` moves to `config/engineer.ts`, callers import it, behaviour unchanged. (e) is step 7's (`fleet deploy` passes `--claude-bin` and `--mod-dir`): not built here.

**3c. Producer output: writes and the out-artifact check.** Files: `src/policy/evaluate.ts`, `src/policy/gate.ts`, `src/templates/cards.ts` (new), `src/anthropic/backend.ts` (the write freeze), `src/config/{types,schemas}.ts` (`max_cards`, G508), `test/policy/evaluate-readonly-writes.test.ts` (new), `test/policy/gate-out-artifact.test.ts` (new), `test/templates/cards.test.ts` (new), `test/anthropic/backend-write-freeze.test.ts` (new). Interfaces: §2 3c. Depends on nothing. Security: Claude.
- **First, an engine probe** (DESIGN §13: re-checked at the start of the step that depends on it): on 2.1.318, a `claude -p` on fleetd's line with `--permission-mode dontAsk` and a wire-hook allow, calling `Write` to a path outside its cwd (the artifact dir is outside the worktree). If the engine writes it, nothing changes; if it refuses outright rather than asking, the line adds `--add-dir <artifactDir>` (G510). Spike rules per CLAUDE.md; the result goes in SPIKE.md and DESIGN §13 (the owner's file: proposed, not edited by the build).
- the write freeze: from the moment a result-tool call of an attempt is allowed (its `hook_callback`, not its `tool_result`), every further file-write callback of that attempt is denied `claude.outcome-recorded`; one assistant message can carry a `fleet_handoff` and a `Write` side by side, and G435's deny starts only at the `tool_result`. Test: the fake issues both in one message, in both orders [G435; G471].
- A read-only Claude type holding `Write` or `Edit` may write a path whose resolved real path is inside its task's artifact dir; a path outside it, through a symlink out of it, the exchange dir, the worktree or anything else is denied `write.read-only`; `.gitignore` stays denied by the invariant; a type without the tool is denied as today; an ESA type is unchanged; `NotebookEdit` stays denied [§3 "they write only their output artifacts"; §6 Sandboxes; G471, G472].
- `fleet_handoff` with outcome `done` on a task declaring a `[]` output is allowed only when that file parses and passes `checkCards` (or `checkDelta` in a revision round, 3h); otherwise denied `gate.out-artifact` with the first failure named (item index, group, citation). `blocked` and `gave-up` handoffs are not checked [§6 Prose and guards; §4a Out; G475].
- `checkCards` table: not a list; empty; over `max_cards`; an item without `input`; deps not earlier indices; an input not a citation list; a group failing the validator; a card whose first group does not cite one artifact-dir file whole (G475). Each a row.
- The scripted backend's handoff path (backend `claude`, readOnly) still passes: its cite files are copied by fleetd, not written through the policy.

**3d. Cards at the spawn.** Files: `src/ports/artifacts.ts` (`writeArtifact`'s `from`), `src/templates/engine.ts` (the spawn passes the list holder as `from`), `test/ports/artifacts-from.test.ts` (new), `test/templates/spawn-cards.test.ts` (new). Interfaces: §2 3d. Depends on 3c (`cards.ts`'s shape). Security: Claude.
- each child root's `card` artifact cites files in that root's own artifact dir: the card's files are copied from the card writer's artifact dir with dirs.ts' copy rules (`O_NOFOLLOW`, regular file, `EXCHANGE_MAX_BYTES`), paths rewritten, every other field kept; worktree-relative citations unchanged [§4a "Project files are read in the worktree"; G476].
- a link, FIFO, missing or over-cap file fails that child's write, and the spawn escalates as a `spawn-input` failure naming the file (the existing G34 path); nothing half-written is left on the child root.
- the implicit spec parent's single card (`engine.ts:781`) is unchanged (its input is the chat's, with no artifact-dir files).
- test: a decompose task's `cards.json` with two cards (one depending on the other), each citing its `card-<n>.md` and a worktree file; after the spawn, each card root's first turn (built with 3f's code or today's) delivers its own `card-<n>.md` into the test writer's exchange dir.

**3e. `user_only` in the mod.** Files: `mod/hooks/lib/agent-schemas.ts` (`fleet_verdict.user_only: boolean`, optional), `test/mod-lib/agent-schemas.test.ts`, `mod/hooks/agent/agent.test.ts` if it pins the schema. Depends on nothing. Claude (plugin-authoring skill). Gate: `claude plugin validate mod`, `tsc -p mod`, `claude plugin test mod`.
- the description says it applies to a verdict `escalate` on an escalation rung: the judge sends it straight to the user, skipping Fable [§4 Escalation "The judge answers, marks it user-only and skips Fable"]. fleetd's side already reads it (`backend.ts`, `ladder.ts:132`); a fleetd test confirms a judge-rung verdict with `user_only` lands on the user rung.

**3f. Role lines and rung first turns.** Files: `src/exchange/role.ts` (new), `src/exchange/first-turn.ts`, `test/exchange/role.test.ts` (new), `test/exchange/first-turn.test.ts` (extended). Interfaces: §2 3f. Depends on nothing. Claude.
- the first turn names the artifact dir (`Artifact dir: <spec.artifactDir>`, fleetd's own line beside `Worktree:`) for every type that may write there (the producers, the judge and Fable as revisers): the binds sit at host paths (R8), so the path is not guessable, and today's first turn names only the worktree (`first-turn.ts:179`).
- every Anthropic task's first turn opens, after the task line, with fleetd's role lines (G477): for a check, which check, the decisions that apply there and the send-back targets the template node allows (`send_back`), "end with fleet_verdict"; for a producer, the declared outputs and how each travels (G473–G475); for a rung, which rung and what accept, send-back, escalate (and `user_only`) or `fleet_answer` do there [§4 Outcomes and gates, Escalation; §10].
- `@question`: the question text fenced, its citations delivered from the asker's artifact dir, then the asker's inputs (as the asker's own first turn resolves them) and its latest handoff; `@escalation`: the trigger kind and reason fenced, the escalate call's citations, the escalated task's inputs, latest handoff, send-back notes and the root's round counters (G478) [§7 Judges; §4a].
- a role line never carries worker text; marker lookalikes in a question are neutralized like any fenced text.

**3g. Gate inputs.** Files: `src/exchange/gate-inputs.ts` (new), `src/exchange/first-turn.ts`, `src/runners/test-run.ts` (green report), `test/exchange/gate-inputs.test.ts` (new), `test/runners/test-run.test.ts` (extended). Interfaces: §2 3g. Depends on 3f (first-turn.ts) and 3c (`checkCards`). Claude; `implement` for test-run's green report.
- judge-tests and judge-card get a line naming the diff base (the root's `last_gate_commit`, else the branch start) and the head (the producing attempt's latest snapshot ref), and that `fleet_git_diff { from, to }` shows it (G479); no diff file is copied [§4 Commits and snapshots "the diff between attempts that judges are shown"; §6 Read-only types].
- a green pre-judge run writes its report into the task's artifact dir as the `test-report` one-off (as red does), so judge-card's declared input cites it (G480) [§4 "with that test report"].
- check-cards (and any task whose input is a list that passes `checkCards`): besides `cards.json` cited whole, each item's groups are delivered with the list's holder as sender, so every `card-<n>.md` is copied into the judge's exchange dir and listed in its manifest; today only `cards.json` is, and the card files it names sit in a dir the judge's sandbox does not mount (`first-turn.ts:143`) (G509).
- judge-card: the paths changed since the base that no fact-sheet citation names, and the changed paths on `policy.executable_config`, each listed as a group of worktree citations under its own header (G481) [§4 Cards "fleetd flags these to judge-card"; §4 Bootstrap Executable config].

**3h. Revisions.** Files: `src/templates/routing.ts` (the op at phase `delta`), `src/templates/plan.ts`, `src/templates/engine.ts`, `src/ports/fleet-ports.ts` (the `deliver-delta` port), `src/templates/cards.ts` (`checkDelta`), `src/exchange/first-turn.ts` (decompose's existing cards), `test/templates/delta-emit.test.ts` (new), `test/exchange/first-turn.test.ts` (extended). Depends on 3c, 3d, 3f, 3g. Claude.
- decompose in a revision round gets, after its inputs, the spec's card pipelines as a store-record file in its exchange dir: root id, state, integrated or not, and each card's citations (G482) [§4 Revisions "with the revised spec and the existing cards as input"].
- in a revision round the card writer writes `delta.json` (`CardDelta`: kept, revised `{ root, card }`, cancelled, added `{ card, deps?, after? }`); 3c's handoff check runs `checkDelta`, so a malformed delta is denied in-turn; added and revised cards follow G475.
- when check-cards accepts and the round moves to phase `delta` (`routing.ts:187`), the plan also queues `deliver-delta { spec, from: <latest done decompose> }`; its port reads the artifact, applies `deltaRefusal`, copies card files as 3d does, and hands the engine the `delta` event; a refusal escalates the spec root `delta-invalid` at the judge rung (G483).
- a reviser's `revised`: the judge or Fable writes the revised spec or card to its own artifact dir (3c lets it, with `Write` in its type, 3k) and cites it; the gate requires non-empty `revised` on `spec-revision` (G484) [§4 Revisions].

**3i. The Haiku chooser.** Files: `src/ports/haiku-chooser.ts` (new), `src/daemon/wire.ts` (set `ports.chooser`), `test/ports/haiku-chooser.test.ts` (new, on a stubbed `haiku` call). Interfaces: §2 3i. Depends on nothing (wire.ts: before 3j). Claude writes the tests; `implement` the module.
- the input is the stable head (`agents/haiku.json`'s prompt, G489) plus the candidates with each type's one-line description and the task's node and input names; the reply must be exactly one candidate name (trimmed); an invalid reply is retried once, then the first candidate [§10 "fleetd validates a type choice … retries an invalid reply once, then takes the first candidate"; §7].
- bounded: 20 s per call (G485); a timeout, an outage, or an account whose meter level is at or above the cap takes the first candidate with no (further) call; usage is recorded to the pipeline's account by `haiku()`.
- a fake test with a two-item `local_equivalent` list: steering on → the chooser runs → the task's agent type is the reply.

**3j. Haiku digests.** Files: `src/wakes/digester.ts` (new), `src/wakes/digest-input.ts` (new), `src/wakes/queue.ts` (the `'wait'` result and prepared texts), `src/wakes/render.ts` (header comment only), `src/daemon/wire.ts` (the digester component), `test/wakes/digester.test.ts`, `test/wakes/digest-input.test.ts` (new), `test/wakes/queue.test.ts` (extended). Interfaces: §2 3j. Depends on 3i (wire.ts). Claude; `implement` for `digest-input.ts`.
- the digester prepares a Haiku text for an (account, project) key once its pending changes have been quiet `haiku.digest_quiet_ms` (5 s), for accounts with a live attachment only; the poll serves a prepared text whose `through` is the key's latest pending event, answers `'wait'` while one is being prepared and the oldest change is younger than `haiku.digest_max_wait_ms` (60 s), and otherwise renders plain (G487) [§7 Chat; §2 chat sessions].
- input: the plain render's lines for the changes, then each changed task's latest handoff summary fenced as data, cut to `policy.haiku.input_tokens` (estimated at 4 characters a token), the stable head first (G488) [§7 Haiku calls].
- a Haiku failure, a timeout, or the account's meter level at or above `anthropic_levers.steer` gives the plain render and no call (G490); the digest text is cut to `RENDER_CAP_BYTES` as today.
- what the person sees is never older or less complete than the plain render would have been: a prepared text whose `through` is behind the pending tail is dropped and re-prepared.

**3k. Prompts, skills and agent types.** Files: `config.example/prompts/{judge,fable,fact-gatherer,spec-writer,card-writer,haiku}.md`, `config.example/skills/{review,card-scoping}.md`, `config.example/agents/{judge,fable,fact-gatherer,spec-writer,card-writer}.json`, `test/fixtures/config/stack/` (the copy), `test/anthropic/prompts.test.ts` (new). Depends on 3c, 3e, 3f (what fleetd's role lines and guards already say is not repeated). Claude writes them (the orchestrator's own model, not a local one); the owner may read them before L1.
- **What each carries** (DESIGN §6 Prose and guards, G497): only what prose alone can: the job, what good output looks like, and the output shape. No line restates a guard that is tested to fire (read-only mounts, `write.read-only`, no Bash, the citation checks, `gate.out-artifact`); each kept non-critical line names the failure it answers.
  - fact-gatherer: the fact sheet as the handoff's citation groups, one claim per citation note, cited `path:line`; what to cover (files the card touches, signatures, conventions, fixtures, the test command, cited where it is defined); never a guess; a `fleet_ask` only for what the code cannot answer (G473).
  - spec writer: scope, acceptance criteria testable from a fact sheet, non-goals, open questions, in `spec.md` cited whole by the handoff, with the code it rests on cited (G474); no questions to the person outside `fleet_ask` (G505).
  - card writer: `cards.json` and one `card-<n>.md` per card (G475), the scoping rules by the shared skill, and in a revision round `delta.json` (G482).
  - judge: one prompt for the gates, check-cards and the judge rung; judges by the card, the fact sheet and the diff it is shown; send-back notes cite what to change; a revised spec is written to the artifact dir; the review skill (fixed: no shell) and the card-scoping skill.
  - Fable: the rung above the judge: settle what was passed up, or send it to the user with the question a person can answer in plain terms (§3 Accounts).
  - haiku: one head for digests and choices: plain words, no fleet terms, ids only where a person acts on them (§3 Accounts).
- agent types: `judge` and `fable` gain `Write` (artifact dir only, 3c; G472) and `max_turns` 50 (G493); `judge` and `card-writer` declare `card-scoping`; `effort` stays `high` for judge and producers, Fable none (G492).
- `prompts.test.ts` (fake only): config.example loads; every Anthropic type's prompt file and skills exist; for each type and performer the fake `claude` records `--system-prompt-file`'s content (the type's prompt then its skills, in order) and `--tools` (G434's set; `Write` only where declared); no prompt contains the words the guards own (a short deny list: "never run", "do not edit code", "change nothing").

**3l. Live runs.** Files: `test/live/exit-run-opus.live.test.ts` (L1), `test/live/spec-run.live.test.ts` (L2), `test/live/fable-rung.live.test.ts` (L3), `test/live/anthropic.live.test.ts` (L4 added), `test/integration/exit-run-world.ts` (`anthropic.realConfig`), `test/integration/claude-world.ts` if L3 needs a rung helper. Depends on everything above that each run exercises (L1: 3a, 3c, 3f, 3g, 3k; L2: also 3d; L3: 3e, 3f, 3k; L4: 3i, 3j). Claude writes them; the orchestrator runs them, one at a time, after asking the owner once (G494).

Gating (G470, G494): `FLEET_LIVE_ANTHROPIC=1` and `FLEET_LIVE_TOKEN_FILE` for every file; L3 also needs `FLEET_LIVE_FABLE=1`; `npm run test:live` sets none of them. Each run prints the meter's rows for its account at the end (weighted tokens and the `costUSD` stand-in) so the estimate below is checked, and sweeps the state dir, logs and `/proc/*/cmdline` for the token as step 2's runs do.

| Run | What it proves | Models and calls | Estimate (API-equivalent) |
|---|---|---|---|
| L1 exit run, successor | the step's end: config.example's prompts and models (`realConfig`); facts by Opus, tests by FakeRouter's test-writer, judge-tests by Opus; a fact sheet that passes the gate and cites `src/add.mjs`, the test file and the test command; a recorded verdict with valid citations; accept → the gate commit, or one send-back then accept (G496) | Opus facts (~8 turns, ~60k in mostly cached, ~5k out); Opus judge-tests (~5 turns, ~40k in, ~3k out); at most one more round | $0.50, at most $1.00 with a send-back |
| L2 spec run | spec writer → `approve` (the test answers it with the socket's `approve { check }`, `fleetd/src/socket/handlers/approve.ts:3`, `:49-50`) → card writer → check-cards → the spawn; `cards.json` passed 3c's check, each card root holds its card files (3d); cancelled at the spawn, no card pipeline runs (G495) | Opus spec writer, Opus card writer, Opus check-cards | $1.00 to $1.50 |
| L3 Fable rung | facts and judge-tests scripted under 3a's override, the test-writer on FakeRouter, `rounds.test: 0` on the card (create_task accepts 0): the scripted send-back exhausts the rounds and escalates to Fable (`roundsExhaustedRung`); Fable's verdict or escalate-to-user is recorded and routed. Fable is the only real model | one Fable call (~6 turns, ~50k in, ~4k out) | $0.50 to $1.00 |
| L4 Haiku | added to `anthropic.live.test.ts`: one chooser call over two candidates (a test config with a `local_equivalent` list) returns one of them; one digest over a few changes returns non-empty text within the cap | two Haiku calls | under $0.01 |

A full pass is about $2 to $3.50; allow about $10 for reruns while 3k's prompts are tuned. L1 and L2 assert structure, never wording (G496).

## 4. Dependency graph and parallel groups

Edges (a ← b means a needs b):

```
3a ← nothing     3c ← nothing     3e ← nothing     3f ← nothing     3i ← nothing
3b ← 3a          3d ← 3c          3g ← 3f 3c       3j ← 3i
3h ← 3c 3d 3f 3g                  3k ← 3c 3e 3f
3l ← L1: 3a 3c 3f 3g 3k · L2: + 3d · L3: 3a 3e 3f 3k · L4: 3i 3j
```

- **R0 (now, in parallel):** 3a (`scheduler/loop.ts`, `runners/evidence.ts`), 3c (`policy/`, `templates/cards.ts`), 3e (`mod/`), 3f (`exchange/role.ts`, `exchange/first-turn.ts`), 3i (`ports/haiku-chooser.ts`, `daemon/wire.ts`). 3k may start drafting prompts here; it commits after its dependencies.
- **R1:** 3b (after 3a), 3d (after 3c; `ports/artifacts.ts`, `templates/engine.ts`), 3g (after 3f and 3c's `checkCards`; `exchange/`, `runners/test-run.ts`), 3j (after 3i; `wakes/`, `daemon/wire.ts`).
- **R2:** 3h (after 3c, 3d, 3f, 3g), 3k (after 3c, 3e, 3f).
- **R3:** 3l, run in the order L4, L1, L2, L3 (cheapest first; L1 is the step's exit).
- Critical path: 3f → 3g → 3k → L1. 3h and L2's spawn leg are off it.

## 5. Who does each sub-item

Local models fit a sub-item whose failing tests exist, that touches one or two files with fully typed inputs (§2), and whose context stays under ~40k tokens (BUILD-STATUS, Local-model assessment: the brief decides the outcome; one small test file and two or three stubs per job). Security, policy, first-turn fencing and anything that runs `claude` are Claude's.

| Sub-item | Test-writer | Implementer | Why |
|---|---|---|---|
| 3a G470 | Claude | Claude | the loop's backend choice; evidence layout |
| 3b G469 | Claude | Claude; `implement` for (f) | (f) is a mechanical move with tests unchanged |
| 3c writes, out check | Claude | Claude | security: the policy's write rule and the gate |
| 3d cards at the spawn | Claude | Claude | file copies from a worker-writable dir |
| 3e `user_only` | Claude | Claude | the mod; local jobs lack the engine types |
| 3f role, rung turns | Claude | Claude | fencing of worker text |
| 3g gate inputs | Claude | Claude; `implement` for test-run's green report | the report is a two-line change with a test |
| 3h revisions | Claude | Claude | engine ops, effects, refusals |
| 3i chooser | Claude | `implement` | small typed module over a stubbed call |
| 3j digests | Claude | Claude (`digester.ts`, `queue.ts`); `implement` (`digest-input.ts`) | the async seam is design; the assembler is a pure function |
| 3k prompts | Claude (`prompts.test.ts`) | Claude writes the prompts | judgement text; the owner may read |
| 3l live | Claude | orchestrator runs | the token, real `claude`, the owner's usage |

Profiles: `implement` = Qwen3.8-27B (two slots). Batch the three `implement` jobs (3b (f), 3g's report, 3i) together once their tests are committed; 3j's assembler after 3i's commit. Every job starts from a commit; review `esa/<job>` with `git diff`; take files with `git checkout esa/<job> -- <paths>`; run the cleanup command after.

## 6. Gaps where DESIGN.md is silent (proposed defaults; building continues on the default)

- **G471. The producers' output route.** DESIGN §10: "a producer's output artifact … travels as its handoff's citations or a file in its artifact dir; a dedicated tool is implementation's call". Proposed: the engine's own `Write`/`Edit`, allowed for a read-only Claude type inside its artifact dir only (3c), with a declared list output checked at the handoff's pre-tool check. Considered and not taken: a `fleet_artifact { name, value }` stub (a new tool in the mod, the gate's closed set and `PRODUCE_STUBS`, for the same early check) and widening `fleet_handoff` (shared with ESA's result-tool schema and every local worker). The handoff check gives the stub's early failure without a new tool, and G435's deny-after-outcome keeps the checked file fixed.
- **G472. Who may write.** Proposed: a Claude type may write only if it declares `Write` or `Edit`, and only inside its own task's artifact dir; the producers declare `Write`, and so do `judge` and `fable`, because a reviser writes the revised spec or card there (§4 Revisions). `NotebookEdit` is never allowed. The prompt says what a judge writes (a revised file, nothing else); nothing else would be read.
- **G473. The fact sheet's form.** Proposed: the fact-gatherer's handoff citation groups are the fact sheet, one claim per citation `note`; a fact with no natural line (the test command) is a note on the file that defines it (`package.json` scripts, a Makefile, a CI file), and only when none exists a `fact-sheet.md` in the artifact dir, cited whole. The fact-gatherer writes no `fact-sheet.json`.
- **G474. The spec's form.** Proposed: `spec.md` in the spec writer's artifact dir, cited whole by its handoff, with groups citing the code it rests on; the `spec` artifact is therefore a citation list, the same form `delta.ts` writes for a revised spec.
- **G475. The card's form.** Proposed: `cards.json` is `[{ input: CitationGroup[], deps?: number[] }]`; a card's first group, headed with its one-line title, cites `card-<n>.md` (its behaviour change, acceptance criteria and non-goals) whole; later groups cite worktree files it touches. `policy.max_cards` (default 20) caps a list; more is a sign the spec needs splitting and is denied with that reason.
- **G476. Card files at the spawn.** Proposed: copied into each card root's artifact dir with the exchange copy rules and cited there (3d), so every downstream first turn delivers them from the card root as today; a copy failure is a `spawn-input` escalation.
- **G477. Role text.** Proposed: one stable system prompt per type; fleetd's first turn says which check or rung this is, the decisions that apply and the targets the template allows, so judge-tests, judge-card, check-cards and both rungs share one cached judge prompt.
- **G478. A rung's first turn.** Proposed: §2 3f's `rungSection`. The asker's inputs are resolved as the asker's own first turn would, so the judge answering a question sees the card and fact sheet the asker saw.
- **G479. The diff a gate judge is shown.** Proposed: a base (`last_gate_commit`, else the branch start) and a head (the producing attempt's latest snapshot ref) named in the first turn; the judge reads it with `fleet_git_diff`. No diff file: the git tools already bound and cap it.
- **G480. A green pre-judge's report.** Proposed: written as the `test-report` one-off in the pre-judge task's artifact dir, as a red one is, so judge-card's declared input resolves.
- **G481. Judge-card's flags.** Proposed: changed paths not cited by the fact sheet, and changed paths on `executable_config`, each a group of worktree citations (whole file) under a header saying why it is listed; computed at the first turn from the diff names.
- **G482. Decompose in a revision round.** Proposed: a store-record file in its exchange dir listing the spec's card pipelines (root, state, integrated, card citations), cited under one header.
- **G483. The delta's emitter.** Proposed: a `deliver-delta` effect queued with the move to phase `delta`; it reads the latest done decompose's `delta.json`, checks it (`checkDelta`, `deltaRefusal`), copies card files (G476) and hands the engine the event; a refusal escalates the spec root with trigger `delta-invalid` at the judge rung. 3c's handoff check makes a refusal here rare (a card pipeline integrating between the handoff and the check is the remaining case).
- **G484. `revised` on a spec-revision.** Proposed: required and non-empty, citing a file in the reviser's artifact dir; denied `gate.citations` otherwise.
- **G485. The chooser's bounds.** Proposed: 20 s per call, one retry on an invalid name, the first candidate on timeout, outage or a capped account; the tick still awaits it (at most 40 s once per choice), which is acceptable while choices are rare (no example type declares a list).
- **G486. Chooser input.** Proposed: the candidates' names with one line each from the type's prompt file's first line, the node id and its input names; no worker text.
- **G487. When digests are prepared.** Proposed: §3 3j's quiet and max-wait times (`policy.haiku.digest_quiet_ms` 5000, `digest_max_wait_ms` 60000); only for accounts with a live attachment; at most one Haiku digest call per account at a time.
- **G488. Digest input.** Proposed: the plain lines, then the changed tasks' latest handoff summaries fenced as data, within `haiku.input_tokens`; anything over its share is cut with "and more", never summarised by a second call in v1 (§7's "summary made by a prior Haiku call" is for larger inputs than digests have).
- **G489. `haiku.json`'s prompt.** Proposed: the chooser and the digester read it as the stable head of every Haiku `system`, then their purpose section; `haiku()` itself stays as built.
- **G490. Haiku near a cap.** Proposed: at or above `anthropic_levers.steer` digests are plain with no call; at or above the cap no Haiku call of any kind (choices take the first candidate). Haiku spends the same account's windows that triggered steering.
- **G491. The general judge.** DESIGN §3 and §6: judges a task with no project, read tools unscoped. No such task can launch (`wire.ts:505`) and nothing creates one before step 5. Proposed: deferred to step 5; then the type `judge` launches on an empty read-only cwd with no git env (as `buildHaikuLine` does), its inputs in the exchange dir only. Until then `task.judge: general` on a project task launches the project judge.
- **G492. Effort.** Proposed: `high` for the judge and the producers as config.example has it; Fable none (the engine's default); tuned from L1–L3's usage rows.
- **G493. Turn budgets.** Proposed: `judge` and `fable` `max_turns` 50; producers `policy.anthropic_max_turns` (100).
- **G494. Live gating.** Proposed: §3 3l's flags; `FLEET_LIVE_FABLE=1` on top for the Fable run; the orchestrator asks the owner once before the first Opus or Fable run and reports each run's meter rows.
- **G495. The live scratch repo.** Proposed: exit-run-world's (`src/add.mjs`, `node --test`); L2's requirements are "add sub(a, b) and mul(a, b)" so the card writer makes at least two cards; L2 cancels at the spawn.
- **G496. What a live run asserts.** Proposed: structure only: groups that validate, citations of the named files, a note mentioning the test command, one recorded verdict with valid citations, the gate commit after an accept; a send-back then accept passes L1 and is reported. No assertion on wording.
- **G497. Prompt acceptance.** Proposed: DESIGN §6 Prose and guards applied line by line; `prompts.test.ts` keeps a short deny list of guard-owned phrases; each kept non-critical line has its reason recorded in BUILD-STATUS's notes for 3k, with the expiry "the first harness review".
- **G508. New config keys.** `policy.max_cards` (G475, 20) lands with 3c; `policy.haiku.digest_quiet_ms` (5000) and `digest_max_wait_ms` (60000) (G487) land with 3j, each in `src/config/{types,schemas}.ts` with its default when absent, so existing fixtures load unchanged. 3c and 3j touch those two files in turn, never together.
- **G509. Card files for the check-cards judge.** Proposed: a list input that passes `checkCards` has its items' groups delivered with the holder as sender (3g), so the judge reads each card's text, not only the list.
- **G510. A producer's write outside its cwd.** If 3c's probe shows the engine refusing a `Write` outside the cwd under `dontAsk` despite the hook's allow, the line adds `--add-dir <artifactDir>` for types that declare `Write`; an §11a addition, proposed to the owner with the probe's log.
- **G498. G469 (a).** Proposed: one backoff step per probe round: a report while the account is already down for `api` does not step; the next launch after the backoff is the probe.
- **G499. G469 (c).** Proposed: each tick, an open `anthropic-mcp:<type>` issue whose type no longer declares `mcp` (or no longer exists) is resolved.
- **G500. G469 (d).** Proposed: `status` gains `anthropic: [{ account, down?: { kind, reason, until? } }]`, `until` a Unix ms time or absent with the text "until a restart or a later event".
- **G501. G470 Gap A's scope.** Proposed: under `--dev` only; the scripted file wins only for the nodes it lists, so a test can script `facts` and run `judge-tests` on Opus, or the reverse (L3 scripts the judge).
- **G502. G470 Gap B.** Proposed: capture the prompt file into evidence (the harness review needs what the agent was told) rather than skip it silently; the pinned test flips to assert the capture.
- **G503. The judge's review skill.** Proposed: `review.md` reads the test report it is given and the diff, and cites every finding; the shell sentence goes (no Claude type has Bash, A-P2).
- **G504. The card-scoping skill.** Proposed: §4's five rules verbatim in `skills/card-scoping.md`, declared by `card-writer` and `judge`, so the writer and the checker read the same text.
- **G505. The spec writer's questions.** D-P7 (open) would send them to the person; until it is ruled, the spec writer's `fleet_ask` climbs the ladder like any producer's.
- **G506. Showing the spec at `approve`.** Proposed: the person reads it through `fleet_result` (G57: the latest handoff and a named artifact) until step 5's inbox and step 6's pane; L2 approves through the socket.
- **G507. Usage of a live run.** Proposed: each live file prints, at its end, the meter's rows for the run's window (weighted tokens per model, the summed `costUSD` stand-in), and the orchestrator records them in BUILD-STATUS beside the run.
- **G521. A spawn-time type choice has no pipeline row** (3i's test-writer, 2026-11-05). When the engine spawns card pipelines and a card's first node needs a type choice, `chooseType` gets a row copied from a transaction that was rolled back (`engine.ts` `#spawn`, `#commitWithChoices`), so the chooser cannot find the account and takes the first candidate without calling Haiku. Proposed: the engine passes the account (and template node) to `chooseType`, or makes the choice after the commit. Assigned to 3d (it edits `#spawn`); 3i pins today's fallback.
- **G522. A missing `haiku` agent type** (3i's implementation review, 2026-11-05): `wire.ts`'s `systemHead` reads `agents.get('haiku')`'s prompt file at each choice; with no `haiku` type every multi-candidate choice silently takes the first candidate (a warning per choice). Proposed: config load refuses a config whose `haiku` type or prompt file is missing once any type declares `local_equivalent`. Assigned to 3k (config.example's types and prompts).
- **Rulings during the 2026-11-05 build (orchestrator; detail in each test file's header):** G511 any present scripted file (not ENOENT) counts as listing every node under --dev; G513 amended: only outcome tools freeze writes for good, `fleet_ask`'s freeze ends when answered; G514 `claude.write-in-flight`, a failed write clears it; G515 MultiEdit stays `write.read-only`; G519 lookalike markers neutralized after NFKC, Cf and \p{M} stripping and escaped-sequence removal (confusables and per-turn nonce fences are a follow-up); G520 every worker-written field in a first turn capped at 16 KiB with a fleetd bytes-cut line outside the fence; G523 status shows a refused `claude` version as `{ kind: 'config' }` for every Anthropic account; G524 (proposed by 3b) every chat sees every account's Anthropic downs; G525 the plain digest lines are fenced in the Haiku input too; G526 Haiku's digest text is cleaned (controls escaped, no `fleetd:` line after NFKC and \p{Zs} folding, capped); G527 a Claude producer may write `<out>.json` only for a list output, else the handoff is denied; W7 `path.*` rules win for read-only types; cards.json checked against the mod's citation schema exactly; the digester ticks every <= 1 s and never calls Haiku for a key past max wait.
- **Rulings, 2026-11-05 ~11:30 -06:00 (orchestrator):** G528 a read-only check of the card files at the spawn's entry, inside the transaction, escalates with `spawn-input`, and a failed copy after commit must not leave a card's first node started without its card; G529 copies go to `<art(task)>/<from>/<rel>`; G530 one byte cap across a value's copies; G590 at most 1000 cited files per value; G521 fixed by the engine passing `{ account }` as chooseType's third argument (HaikuChooser uses it when the pipeline row is missing); G570–G572 accepted; G573 deleted paths flagged by name inside the fence; G574 checked in L1; G575–G577 accepted; for L1, `exit-run-world.ts:85-96` must not rewrite config.example's prompts and models (`realConfig`).
- **3h rulings, 2026-11-05 ~12:30 -06:00 (orchestrator):** G591–G594 accepted; G595 in 3h (check-cards in a round gets the delta's card files); a refused delta opens `delta-invalid` on the decompose task, the op `{ op: 'deliver-delta', task, spec, from }` carried as an effect trigger: accept re-issues, send-back re-runs decompose in the same revision round with phase reset to `cards`; G484 amended: `revised` required for a scope-change only, checked when present on a clarification; checkDelta also runs at the decompose's handoff in a revision round; an added card depending on a root the same delta cancels is refused; for 3l, scripted.ts's verdict schema needs `revised`.
- **3l rulings, 2026-11-05 13:05 -06:00 (orchestrator):** G596 one log line per real-engine Anthropic attempt at its end, `{"msg":"claude: attempt cost","attempt":<id>,"costUSD":<n>}` (backend.ts #gone), summed by the live tests' printUsage; G597 L1 reports whether the judge's fleet_git_diff resolved refs/fleet/* (G574) and fails only on an errored call; G598 test/live/exit-run-anthropic.live.test.ts runs on realConfig (prompt and agent overrides, no scripted type files, NO_FABLE) and asserts ranOnEngine; G599 a scripted spec-revision takes notes as { kind, text } and an optional `revised`. L1 runs its card with rounds.test 1.

## 3l run plan (for a new session; written 2026-11-05 14:06 -06:00)

The owner asked (2026-11-05 14:05) for a new session to do the live runs. Budget: ~$2–3.50 a full pass, ~$10 with reruns while prompts are tuned (API-equivalent; on the subscription it is usage-window weight). Stop and ask the owner before going past ~$10, before a third rerun of any one test, or before any prompt change larger than wording.

**Before the first run.** `git status` clean at 9f80858 or later. `cd fleetd && PATH=/usr/bin:$PATH npm test` 0 fail; `npm run test:int` 0 fail. `~/.config/fleet/accounts/owner.token` exists (O1); `~/.local/bin/claude --version` is 2.1.318 (G442 refuses others: if it changed, stop and ask). The token never goes on a command line: always `FLEET_LIVE_TOKEN_FILE=$HOME/.config/fleet/accounts/owner.token`. Each test prints `USAGE` rows and cost-line sums: copy them into the results.

**Order (cheapest first; each must pass before the next):**

| # | File (fleetd/test/live/) | Extra env | What it shows | Est. |
|---|---|---|---|---|
| 0 | `anthropic.live.test.ts` (its L4 section: Haiku chooser + digest; the file's older L1–L3 sections are step 2's haiku checks, same names, different runs) | — | Haiku picks a type among candidates; a digest is prepared off the poll and served | < $0.02 |
| 1 | `exit-run-anthropic.live.test.ts` | — | step 2's exit run again, now on the real engine via realConfig (G598) | < $0.02 |
| 2 | `exit-run-opus.live.test.ts` (L1, the step's exit) | — | Opus facts and judge-tests with config.example's prompts; a real accept, gate commit, cost lines; reports G574 | ~$0.50–1 |
| 3 | `spec-run.live.test.ts` (L2) | — | Opus spec writer → approve → card writer → check-cards → spawn; cards.json checked, cards copied | ~$1–1.50 |
| 4 | `fable-rung.live.test.ts` (L3) | `FLEET_LIVE_FABLE=1` | one real Fable rung decides and is routed | ~$0.50–2 |

Command shape: `cd fleetd && FLEET_LIVE_ANTHROPIC=1 FLEET_LIVE_TOKEN_FILE=$HOME/.config/fleet/accounts/owner.token PATH=/usr/bin:$PATH node --import tsx --test test/live/<file>` (L3 adds `FLEET_LIVE_FABLE=1`). Run in the background with a log under the session scratchpad; set `FLEET_KEEP_EXIT_RUN=1` only when a failure needs its world kept (it keeps a 0600 token copy under /tmp: delete it after).

**When a run fails.** The assertions are structural (G496), never wording. Read the kept transcript (`FLEET_KEEP_EXIT_RUN=1`, then the world's `<state>/tasks/<id>/evidence/`), decide whether it is fleetd (a bug: fix through the usual test-writer → review → implementer → review path, no live spend), the harness (fix the test, reviewed), or the prompt (a wording change in config.example/prompts/*.md, copied byte-identical to test/fixtures/config/stack/, with prompts.test.ts still passing; a reviewer reads the change against DESIGN). Then rerun only that test. A prompt change is the owner's to see: list each one with its reason in the results.

**Record.** SPIKE.md gets a new section (date, claude version, per test: pass/fail, attempts, turns, tokens, cost, G574's line for L1, Fable's decision for L3, any prompt change and why). BUILD-PLAN's step 3 row and BUILD-STATUS's top bullet get the outcome; this plan's §0 "the step ends" is met when L1 passes. Update the build-progress memory.

**Not in this session:** O7 (the owner's, as `fleet`); 7g's two nits and G519's nonce fences (follow-ups); anything needing the router or GPU (none of L1–L4 does: the test-writer is FakeRouter's).

**3l live-run rulings, 2026-11-05 16:30 -06:00 (orchestrator; SPIKE.md §16):** G600 the live tests attach again before any late socket call (`attachAgain`), since they never poll. G601 a dev-only engine debug log: `--dev` with `FLEET_DEV_CLAUDE_DEBUG=1` passes `--debug-file <configDir>/debug.log` (G443's flag, never in production). G602 G432's guard exempts the engine's own unknown-tool refusal, bound to the call (the exact measured text naming the tool_use's own name, a plain string) and only for a name not on the line; reviewed. Open for the owner: what a check-cards judge may cite (its subject is exchange-only; DESIGN §4a Out), and how `cards.json`'s artifact-dir citations reach a reader that cannot read that dir. Follow-up (the G602 review): `backend.ts #toolResult` skips G432's guard entirely for a tool_result with no `tool_use_id` (`callId === ''`); decide whether that should be a fault. **G610 (owner, 2026-11-05 22:30 -06:00): it is a fault.** The exemption is gone from `backend.ts #toolResult` and `haiku.ts`. A tool_result with no `tool_use_id` binds to no hooked call, so it trips G432's guard (down config, outage). Tests: N11b in `backend-endings.test.ts`, and H8 in `haiku.test.ts`.

**Owner's rulings on L2, 2026-11-05 16:40 -06:00, and their build:** G603 citations of handed files (the session's exchange dir) are valid, and delivery passes them on (DESIGN §4a Out amended). G604 fleetd rewrites a delivered JSON copy's paths to the copies delivered with it; the receiver never maps the writer's dirs. G605 Anthropic agents' text names fleet tools in full. G606 a periodic fleet-gap audit (DESIGN §12b), not built. G607 `printUsage` waits up to 30 s for each real attempt's cost line. 3l is complete: L1–L4 pass on the final code (SPIKE.md §16); **step 3 ends**.
