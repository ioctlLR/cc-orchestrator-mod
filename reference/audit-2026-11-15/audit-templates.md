# Audit: templates, template engine, runners, scheduler, policy (read-only, 2026-11-15)

Entry chain used throughout: `fleetd/src/main.ts` -> `wireFleetd` (`fleetd/src/daemon/wire.ts:203`). Script acts: `wire.ts:503-510` registry -> `Scheduler` (`wire.ts:715-718`) -> `scheduler/loop.ts:885 #startActs` -> `#claimAct`/`#runAct`.

## Templates (config.example/templates/*.json)

| Template | Names | Resolvable? | Verdict |
|---|---|---|---|
| spec.json | spec-writer, user, card-writer, judge, spawn software / qa, script:land, script:merge (approval: merge) | all agent types in config.example/agents; land, merge in wire.ts:506,509 | BUILT |
| software.json | fact-gatherer, test-writer, judge, implementer, reviewer, fixer, script:test, script:integrate (on_conflict: fix) | types exist (local ones' profiles test-write, implement, review, fix in esa-profiles.json); test, integrate wire.ts:504-505; on_conflict routing.ts:128 | BUILT |
| qa.json | external:ci, fact-gatherer, qa-runner, triage | ExternalChecks (runners/external.ts, wire.ts:490,499); profiles qa, triage exist | BUILT (note: any `external:<name>` is treated as CI; the name is ignored) |
| build.json | script:build | wire.ts:507 -> land.ts buildOnly | BUILT |
| deploy.json (D-P15) | user check, script:deploy | wire.ts:508 -> land.ts:124 deployOnly | BUILT |

Script kinds registered: test, integrate, land, build, deploy, merge; all used by a template. No orphan script kind.

## Engine / routing (DESIGN §4)

| Item | Doc | Verdict | Evidence |
|---|---|---|---|
| Template load + validation | §4 Templates; STEP-1 4 | BUILT | wire.ts:269 validateTemplates; templates/validate.ts |
| `by: script:<n>` checked against runners at load | §4 Templates (performers) | PARTIAL | validate.ts:36-38 accepts any `script:.+`; config/refs.ts has no script check. Unknown name loads, then sits `ready` forever with reason "no runner for script:<n>" (loop.ts:890-892) |
| Functions produce/check/revise/act/spawn/join | §4 Templates | BUILT | walk.ts, routing.ts, engine.ts |
| Gates, commits, snapshots, rollback_to | §4 Commits | BUILT | wire.ts:318-325 git ports; git/snapshots.ts |
| Send-back + rounds; rounds exhausted escalates | §4 Routing | BUILT | routing.ts; ladder.ts |
| Steering local_equivalent + Haiku chooser | §4 Routing, §5 | BUILT | engine.ts:276,420 chooseType <- ports chooser wire.ts:441; loop.ts:412 #steer |
| Merge approval standing / ahead / report | §4 Merge | BUILT | engine.ts:960-963; approveAhead wire.ts:617 -> socket/handlers/approve.ts:45 |
| Revisions / delta | §4 Revisions | BUILT | delta.ts planDelta; first-turn revision lines |
| QA defects -> re-enter decompose (rounds.qa) | §4 software stack, Land and QA | PARTIAL | routing.ts:337-345 appends a fresh `decompose` (in: [spec] only). resolveInputs (artifacts.ts:41-52) searches only the spec root, defects live in child qa pipelines; first-turn.ts:157 (engine.inputs -> engine.ts:311) has no QA/defects path; card-writer prompt never mentions defects. Facts: the re-entered decompose is handed the spec alone, and whatever list it writes is spawned with no delta. Known as G81 (BUILD-STATUS.md:451, 'Needed before 9b's exit run'), never built, yet step 2 is ticked complete. Test delta.test.ts:576 checks only counts |
| Triage outcomes (flaky -> one QA re-run) | §4 Triage | PARTIAL | only prompt text (prompts/triage.md:3); no routing for a QA re-run; triage is read-only with no bash |
| D-P17 escalation cap | §15 D-P17 | BUILT | ladder.ts:75-79 |
| D-P19 role rule, noCompletion | §6, §15 D-P19 | BUILT | gate.ts:365; refs.ts:112; engine.ts:1031 |

## Runners (DESIGN §4; BUILD-PLAN step 2 item 6)

| Item | Verdict | Evidence |
|---|---|---|
| Bootstrap fetch/build split, policy check, asks | BUILT | wire.ts:475-481, launchSpec wire.ts:548-561 |
| Bootstrap: fleetd's own downloads (uv sdists, G144) | NOT BUILT | wire.ts:479 `download` throws "not wired yet (G423)"; uv.ts:136 downloads() feeds it. Docs admit it (BUILD-STATUS:263, D-P10-PLAN:105) |
| Resync | BUILT | wire.ts:482, 418, 429, 720-725 |
| Pre-judge (script:test) | BUILT | wire.ts:504 |
| Integrate (+ conflict -> fix, spec bootstrap re-run G612) | BUILT | wire.ts:505 |
| Land pr / build | BUILT | wire.ts:506 |
| Merge (pr, build ff, forge poll) | BUILT | wire.ts:509, 603 merge.start |
| Merge: target moved -> merge in, re-QA; conflict -> project judge (DESIGN §4 Merge) | PARTIAL | merge.ts:48-49,201,208 return target-taken/target-conflict; mapped to script ok:false (G615) so it goes to the user; re-QA and judge routes are G241, open |
| External CI poll | BUILT | wire.ts:490, 598 |
| Evidence on close | BUILT | cleanup.ts -> evidence.ts; close port wire.ts:498 |
| Cleanup on close + startup pass | BUILT | engine op cleanup -> close port; wire.ts:683-688 |
| Retention (retention_days delete) (DESIGN §4 Cleanup) | UNREACHABLE | Cleanup.retention() called only from socket/handlers/gc.ts:42; gc has no sender and no timer calls it |
| Stale pipelines (mark, issue, cancel) (DESIGN §4 Cleanup) | UNREACHABLE | Cleanup.stale() only from gc.ts:43 |
| pruneIncoming (G148) | UNREACHABLE | only gc.ts:44 |
| Clone git gc (G272) | UNREACHABLE | Cleanup.gc() (cleanup.ts:308) has no caller at all; git/run.ts:40 sets gc.auto=0 |
| evidence_grace_days | NOT BUILT (by plan) | config only; "unused until" the §12b review (BUILD-PLAN step 2 item 10) |
| Check reports | BUILT | wire.ts:499 CheckReports |
| Merge report dependency section (versions, dates) (DESIGN §4 Bootstrap) | PARTIAL (admitted) | check-report.ts:198 `shortcut:` names changed manifests only |

## Scheduler (DESIGN §5; BUILD-PLAN step 2 item 8)

| Item | Verdict | Evidence |
|---|---|---|
| Tick, ordering, swap_quantum, wait classes, D-P2 yield, per-model limits, null slots | BUILT | loop.ts:364-409 -> plan.ts; router/limits.ts:11-14 |
| Holds / releases | BUILT | loop.ts:537-560 |
| Wait messages as issues | BUILT | loop.ts:403, 964 |
| Swap log (record) | BUILT | loop.ts:404, 995 |
| Load time per model | BUILT | loop.ts:518-522 load_ms_ewma |
| Throughput per model (DESIGN §5 last bullet) | NOT BUILT | no throughput field anywhere in src (§5 last bullet) |
| Pause / resume / stop (incl. Claude, D-P19(3)) | BUILT engine side | loop.ts:290-312, 568; sender gap already known |
| Outages, replacements, restart | BUILT | loop.ts:225-236, 798-810 |
| Usage pacing / slow start / steer / cap | BUILT | usage.ts:184,217,226-267; loop.ts:692; backend.ts:357 |
| D-P18 stalled acts, parent-root hold, answers to any backend | BUILT | loop.ts:431-438, 1014-1038; wire.ts:454-459, 729-730 |

## Policy (DESIGN §6)

| Item | Verdict | Evidence |
|---|---|---|
| Asks at once, scopes once/task/type, grants | BUILT | gate.ts:179-191, 352; wire.ts:364-373 |
| Late approve/deny of a parked task after restart | BUILT | gate.ts:197-216 |
| Citations validation | BUILT | policy/citations.ts; wire.ts:365 |
| Image region crop to vision.min_px | NOT BUILT | no crop code; min_px only in schema (§4a; not claimed built) |
| Loop detection (sequence, error streak, ngram, no-progress) | BUILT | watch/loops.ts; esa/backend.ts:814; anthropic/backend.ts:402 |
| Skills in system prompt | BUILT | anthropic/backend.ts:281; esa/delegate-spec.ts:65-70 |
| D-P14(3) needsBootstrap | BUILT | wire.ts:548; loop.ts:444 |

## Not opened (UNVERIFIED)

Gradle/Android bootstrap (D-P10-PLAN As built), toolchain refusal, "script runs change no tracked file", executable-config asks, bash_prefixes and the git deny list, local-type MCP, the per-type question cap (X8), STEP-1..4/7 plan bodies, BUILD-STATUS lines 240-574 (incl. G334/G370 routes listed open at :263).

## Sweeps

- EngineEvent kinds: every kind has a non-test emitter outside templates/ except `delta`, which the engine's own deliver-delta effect emits (delta.test.ts header 3h). No orphan.
- policy.json / loops.json top-level keys: only evidence_grace_days has no reader outside config/.

BUILT count: 39 (templates 5, engine 9, runners 10, scheduler 9, policy 6).
