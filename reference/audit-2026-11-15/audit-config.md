# Config audit (read-only), 2026-11-15

Scope: DESIGN.md §12 (lines 645-662), `config.example/` (at the repo root; there is no `fleetd/config.example/`),
`fleetd/src/config/schemas.ts`, and readers under `fleetd/src/` (tests excluded). Paths below are relative to `fleetd/`
unless they start with `../`.

Verdicts: BUILT, INERT (validated, never read or read with no effect), NOT BUILT, UNDOCUMENTED (read, but not in
DESIGN §12 or config.example), PARTIAL, UNVERIFIED.

## policy.json (schemas.ts:150-200; DESIGN §12 line 657; config.example/policy.json)

| Key | Verdict | Read / effect |
|---|---|---|
| attachment_expiry_polls | BUILT | socket/server.ts:296 expires attachments after polls x poll_interval_ms |
| poll_interval_ms | BUILT | socket/server.ts:281, :296; attach.ts:103 sent to clients. In example; DESIGN only "missed poll intervals" |
| stop_ignored_denies | BUILT | anthropic/backend.ts:577 SIGTERM after N ignored denies |
| defaults.max_attempts | BUILT | templates/engine.ts:164 |
| defaults.rounds.{test,review,qa} | BUILT | templates/engine.ts:1059 |
| defaults.active_ms | BUILT | watch/active-time.ts:40, used by esa/backend.ts:849, anthropic/backend.ts:1139 |
| defaults.priority | BUILT | templates/engine.ts:167 -> scheduler/plan.ts:204 |
| retention_days | BUILT | runners/cleanup.ts:183; router/monitor.ts:427 |
| stale_days | BUILT | runners/cleanup.ts:206 |
| evidence_grace_days | INERT | no reader in src. DESIGN §4 Cleanup line 407 says a finished review shortens retention to it; BUILD-PLAN.md:88 says "unused until then" (the review is §12b deferred). Honest, but inert |
| haiku.input_tokens | BUILT | wakes/digester.ts:123 |
| haiku.digest_quiet_ms | UNDOCUMENTED | wakes/digester.ts:96. Not in DESIGN or example (STEP-2/3 G487, G508) |
| haiku.digest_max_wait_ms | UNDOCUMENTED | wakes/digester.ts:96, :167 |
| citation_header_words | BUILT | policy/gate.ts:400,406,443; runners/integrate.ts:553 |
| max_cards | UNDOCUMENTED | policy/gate.ts:450,467; templates/engine.ts:569; exchange/first-turn.ts:176,192 (G475) |
| swap_quantum_ms | BUILT | scheduler/plan.ts:296 (DESIGN names it `swap_quantum`) |
| yield_min_hold_ms | BUILT | scheduler/plan.ts:169 |
| wait_classes.{urgent,patient}.max_wait_ms | BUILT | scheduler/plan.ts:248, :359 |
| parcel_caps.{total_bytes,file_bytes,items} | BUILT | socket/handlers/parcels.ts:144-154 |
| token_expiry_warn_days | BUILT | anthropic/token.ts:235 -> anthropic/down.ts:181; runners/github-token.ts:107 |
| min_release_age_days | BUILT | runners/bootstrap/index.ts:245 |
| executable_config | BUILT | esa/backend.ts:546; anthropic/backend.ts:467; runners/check-report.ts:194; exchange/gate-inputs.ts:75 |
| relay.{reserve_tokens,handoff_words} | BUILT (UNDOCUMENTED in §12/example) | esa/config-extra.ts:26-32 -> ESA engine config. DESIGN §2a names them |
| anthropic_levers.{slow,steer,cap} | UNDOCUMENTED | anthropic/usage.ts:70 (canStart :262, steering :218); wakes/digester.ts:120,164; ports/haiku-chooser.ts:52; uplink/project.ts:55 (G438) |
| stop_turn_grace_ms | UNDOCUMENTED | anthropic/backend.ts:944 (G444) |
| handoff_deadline_ms | UNDOCUMENTED | anthropic/backend.ts:949 (G444) |
| ask_issue_after_ms, anthropic_max_turns | retired | schemas.ts:146 drops them silently |
| inbox item expiry | NOT BUILT | DESIGN §9 line 568 and §12 line 657 say policy.json holds it; no schema key. STEP-5-PLAN.md:24 item 12 open (not claimed) |
| notification button scopes | NOT BUILT | same (DESIGN line 568); scopes hard-coded once/task/type (store/schema.sql.ts:186) |
| link lifetimes | NOT BUILT | same; socket/handlers/issue.ts:182 `shortcut:` "the nonce never expires"; Worker hard-codes R2 lifecycle / push TTL |

## loops.json (schemas.ts:204-215)

| Key | Verdict | Read / effect |
|---|---|---|
| seq_max_len, seq_repeats | BUILT | watch/loops.ts:239,249,251 |
| error_streak | BUILT | policy/gate.ts:166 |
| no_progress_ms | BUILT | watch/loops.ts:267 |
| ngram.{min_output_tokens,n,window,threshold} | BUILT | watch/loops.ts:214,216,293; detector built at esa/backend.ts:814, anthropic/backend.ts:402 |

## accounts/<name>.json (schemas.ts:21-36; DESIGN line 647)

| Key | Verdict | Read / effect |
|---|---|---|
| names | BUILT | socket/handlers/parcels.ts:98 recipient match; scheduler/wait-messages.ts:51 |
| wait_class | BUILT | scheduler/loop.ts:1075 |
| engineer | BUILT | socket/handlers/common.ts:129,135; token.ts:32; refs.ts:64 |
| unix_user | BUILT | config/load.ts:280-292 uid resolution |
| google_sub | BUILT | uplink/dispatch.ts:104; uplink/push.ts:26 |
| anthropic.rate.rpm | BUILT | anthropic/usage.ts:194 min gap in pacingMs (used at anthropic/backend.ts:357) |
| anthropic.rate.tpm | INERT | no reader; STEP-2-PLAN.md:736 G438 "`tpm` unused in v1"; DESIGN and owner.json example present it as live |
| budget.windows[].span_s / weighted_tokens | BUILT | anthropic/usage.ts:82-127, canStart :246 |
| budget.usd_per_day | BUILT | anthropic/usage.ts:235 refuses starts; cost fed at anthropic/backend.ts:867, haiku.ts:290 |
| pacing.base_ms / max_ms | BUILT | anthropic/usage.ts:189 (delay), :264 (slow start) |

## endpoints.json (schemas.ts:40-65; DESIGN line 648)

| Key | Verdict | Read / effect |
|---|---|---|
| llama-router.backend / anthropic.backend / auth | BUILT (literal guards) | schema literals; no runtime branching needed |
| llama-router.base_url | BUILT | router/esa-config.ts:49 |
| models.*.max_parallel | BUILT | router/limits.ts:11 -> discovery.ts:65 -> scheduler/plan.ts:78,217 |
| models.*.max_total | BUILT | scheduler/loop.ts:1081 |
| models.*.speed_class | INERT | no reader. DESIGN line 721 (deferred) only refreshes it |
| models.*.quality_class | INERT | no reader |
| models.*.vision.min_px | INERT / NOT BUILT | no reader; the image-region crop DESIGN §4a line 445 describes is not built (citations.ts only passes `region` through) |
| monitor.{router_poll_ms,status_poll_ms,down_after} | BUILT (UNDOCUMENTED in DESIGN) | router/monitor.ts:125,126,197-199,370; present in example |
| anthropic.models.*.token_weight | BUILT | anthropic/usage.ts:29 |
| router.key (file) | BUILT | router/esa-config.ts:50 |

## agents/<type>.json (schemas.ts:83-135; DESIGN line 649)

| Key | Verdict | Read / effect |
|---|---|---|
| name | BUILT | used throughout (refs.ts, haiku checks) |
| model / profile | BUILT | backend selection (schemas.ts:135 transform) |
| system_prompt_file | BUILT | esa/backend.ts:276; anthropic/backend.ts:280 |
| tools (incl. fleet tools by bare name) | BUILT | policy/evaluate.ts:135,141; policy/classify.ts:102,118; runners/bootstrap/index.ts:81 |
| read_only | BUILT | esa/backend.ts:542; anthropic/backend.ts:463 -> evaluate.ts:271 |
| bash_prefixes | BUILT | policy/evaluate.ts:344,354,375 |
| diagnostics | BUILT | esa/backend.ts:545; anthropic/backend.ts:466 |
| network | BUILT (reject only) | schemas.ts:113; esa/delegate-spec.ts:58 |
| home_binds | BUILT | esa/delegate-spec.ts:75-102; evaluate.ts:323; refs.ts:32 |
| mcp | PARTIAL | evaluate.ts:163 asks on an MCP call; claude types with non-empty mcp are refused (anthropic/launch.ts:236, scheduler/loop.ts:629, G457 "fleetd writes no MCP config yet"); ESA types: delegate-spec.ts never passes servers |
| skills | BUILT | esa/delegate-spec.ts:68; esa/backend.ts:278; anthropic/backend.ts:281 |
| effort | BUILT (claude only) | anthropic/launch.ts:175,259; haiku.ts:164 |
| git | BUILT | anthropic/launch.ts:251,183 GIT_DIR |
| active_ms | BUILT | watch/active-time.ts:40 |
| max_questions | BUILT (ESA only) | esa/delegate-spec.ts:105 |
| max_turns | PARTIAL | claude: anthropic/launch.ts:170 `--max-turns`; ESA: only a warning (delegate-spec.ts:107), self-documented in schemas.ts:110 |
| scope (project / global) | INERT | required by schema, no reader anywhere in src; every example sets it |
| local_equivalent | BUILT | templates/routing.ts:23 |
| grey | BUILT (UNDOCUMENTED in §12 key list) | policy/evaluate.ts:169,360; in implementer.json example; DESIGN §6 line 487 mentions "whatever a type marks grey" |
| D-P19 template drop (no completing tool) | BUILT | config/refs.ts:105, called config/load.ts:135 |

## merge.json (schemas.ts:219-243; DESIGN line 656)

| Key | Verdict | Read / effect |
|---|---|---|
| target | BUILT | socket/handlers/create-task.ts:52; attach.ts:93; bootstrap/gradle.ts:190 |
| unit_test (+ D-P17 placeholder = unset) | BUILT | runners/test-run.ts:72-74 via isSetCommand (cli/merge-starter.ts:44); used integrate.ts:260, test-run.ts:111 |
| ecosystems | BUILT | runners/bootstrap/index.ts:157,199,207 |
| inputs | BUILT | bootstrap/index.ts:155; check-report.ts:192 |
| build_scripts | BUILT | bootstrap/policy.ts:20; bootstrap/util.ts:16 |
| network_exceptions | BUILT | bootstrap/util.ts:15; cargo.ts:50 |
| land | BUILT | runners/land.ts:91; runners/merge.ts:130 |
| build (+ placeholder) | BUILT | runners/land.ts:98-100,172,203-204 |
| remote | INERT | no reader; land/PR uses the project's `forge_remote` (land.ts:161). Example sets `"remote": "origin"`; DESIGN line 656 lists "the remote" |
| ci_checks | BUILT | runners/external.ts:288 |
| approval | BUILT | templates/engine.ts:966 |
| gradle.{root,tasks} | BUILT (not in §12) | bootstrap/gradle.ts:42,149 (D-P10-PLAN) |
| outputs | BUILT (not in §12) | runners/land.ts:265 |
| deploy.{command,hosts,env} | BUILT (not in §12, only §15 D-P15) | runners/land.ts:128-145, wired daemon/wire.ts:508 |

## projects/<source>/<org>/<repo>.json (schemas.ts:262-267)

| Key | Verdict | Read / effect |
|---|---|---|
| account | BUILT | create-task.ts:50; parcel-import.ts:55; land.ts:161 |
| forge_remote | BUILT | land.ts:161 |
| checkout | BUILT | socket/handlers/attach.ts:32 |

## esa-profiles.json (schemas.ts:247-258)

| Key | Verdict | Read / effect |
|---|---|---|
| model, kinds, thinking, sampling, description | BUILT (effect in ESA, UNVERIFIED there) | passed whole at router/esa-config.ts:53 |

## templates/<name>.json (schemas.ts:271-294)

All node/template keys have readers: on_conflict routing.ts:128; returns_to walk.ts:24; send_back gate.ts:344; commit plain.ts:70; approval plain.ts:126; join delta.ts:93; spawn.over routing.ts:189; in/out engine.ts:831; rounds engine.ts:1060; parent engine.ts:162; input artifacts.ts:44. `workspace` is the literal `git` (nothing to branch on). BUILT.

## Config files

| File | Verdict | Note |
|---|---|---|
| mcp/<server>.json | NOT BUILT | DESIGN line 650; no loader, no reader (G457) |
| skills/<name>.md | BUILT | config/load.ts:435 |
| loops.json, policy.json, endpoints.json, esa-profiles.json | BUILT | FILE_KINDS schemas.ts:298 |
| worker.json, uplink.key | UNDOCUMENTED in DESIGN §12 | uplink/client.ts:28-46 (own zod schema `{url}`; read once at start). STEP-5-PLAN.md:73 documents it |
| scripted/<type>.json | UNDOCUMENTED in DESIGN | backends/scripted.ts:83 (dev only; STEP-2/3 G54, G470) |
| accounts/<a>.cloudflare | UNDOCUMENTED in §12 | runners/land.ts:130 (D-P15 only) |
| accounts/<a>@<owner>.github | UNDOCUMENTED in §12 | runners/forge.ts:26 |
| android/debug.keystore | doc'd in D-P10-PLAN only | runners/bootstrap/gradle.ts:220 |

## Counts

BUILT (incl. "BUILT, doc gap" rows, each key counted): about 112 (policy 26, loops 8, accounts 11, endpoints 10,
agents 17, merge 16, projects 3, esa-profiles 5, templates ~16).
Non-BUILT: INERT 7 (evidence_grace_days, tpm, speed_class, quality_class, vision.min_px, agents.scope, merge.remote),
NOT BUILT 4 (3 policy inbox/link keys, mcp/<server>.json), PARTIAL 2 (mcp, max_turns),
UNDOCUMENTED 7 policy keys plus 5 files.
