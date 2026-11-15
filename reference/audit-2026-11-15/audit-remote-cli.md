# Audit: remote side (Worker, uplink, watchdog) and the `fleet` CLI — 2026-11-15

Read-only. Paths relative to /home/afward/src/cc-orchestrator-mod. fleetd entry for the uplink: `fleetd/src/daemon/wire.ts:665-674` (makeDispatcher with `server` = route table from `wire.ts:630-637` and `own` = issue calls + `fileCalls`). Worker entry: `worker/src/index.ts:50-72`.

## (a1) Connector MCP tools (worker/src/mcp.ts TOOLS, dispatched at mcp.ts:146-151 via OAuthProvider apiRoute /mcp, index.ts:59-61)

| Tool | Call (connector ALLOW, dispatch.ts:25) | fleetd handler | Verdict |
|---|---|---|---|
| fleet_assign | create_task | handlers/create-task.ts via buildCalls (wire.ts:630); short-name + Haiku inference dispatch.ts:77-97 | BUILT |
| fleet_status | status | handlers/status.ts | BUILT |
| fleet_result | result | handlers/result.ts (wire.ts:635), schema {task, artifact?} | BUILT |
| fleet_answer | answer | handlers/answer.ts {question,text} | BUILT |
| fleet_cancel | cancel (id→task, mcp.ts:25-28) | handlers/cancel.ts | BUILT |
| fleet_retry | retry (id→task) | handlers/retry.ts | BUILT |
| fleet_unseen | unseen | handlers/unseen.ts | BUILT |
| fleet_parcel_list | parcel_list | handlers/parcels.ts:211 `strict({ box: z.enum(['in','out']) })` — box REQUIRED; MCP schema has it optional and description says "in, the default"; mcp.ts passes args unchanged (no default; the terminal mod fills `in` at mod/hooks/client/parcels.ts:323) | PARTIAL (call without `box` → bad_request) |
| fleet_parcel_read | parcel_read | handlers/parcels.ts:246 | BUILT |
| fleet_issue | issue | uplink-own, handlers/issue.ts:90 (wire.ts:667) | BUILT |
| fleet_mark_seen | mark_seen | handlers/issue.ts:197 via buildCalls | BUILT |
| fleet_upload_link | upload_link | uplink-own, uplink/files.ts:52 (fileCalls, wire.ts:667) | BUILT |
| fleet_download_link | download_link (+key) | uplink-own, uplink/files.ts:95 | BUILT |
| (DESIGN §10 L576, L591) connector "parcel send (an artifact goes as its URL)" | parcel_send not in connector ALLOW, no MCP tool | handler exists (parcels.ts) | NOT BUILT |
| (DESIGN §10 L576 "the terminal chat's tools" incl. parcel import) | parcel_import not in ALLOW, no MCP tool | handler exists | NOT BUILT (acknowledged only in STEP-5-PLAN L169) |

## (a2) Web app actions (worker/src/app.ts appFetch, index.ts:57)

| Route / action | Call (web ALLOW, dispatch.ts:28) | Handler | Verdict |
|---|---|---|---|
| GET /app inbox | issues | issue.ts:126 (own) | BUILT |
| GET /app/fleet | status | status.ts | BUILT |
| GET /app/item/:id | issue_open, result{artifact:'report'}, issue_link | issue.ts:104,171; result.ts | BUILT |
| POST /app/act approve {ask,scope} / {check} | approve | approve.ts:15 accepts both | BUILT |
| POST /app/act deny {ask|check, notes?} | deny | deny.ts:11 | BUILT |
| POST /app/act answer | answer | answer.ts | BUILT |
| POST /app/act cancel | cancel | cancel.ts | BUILT |
| POST /app/act dismiss | issue_dismiss | issue.ts:156 (own) | BUILT |
| SW notification Approve/Deny buttons (app.ts SW) → /app/act {call, ask} | approve scope once (inbox.ts:167) / deny | as above | BUILT |
| POST /app/subscribe | DO only (S1), no fleetd call | uplink.ts:72 | BUILT |
| /app/login, /google/callback (app. state), /app/notifications, /sw.js | — | — | BUILT |
| /up/<t> PUT then upload_done | upload_done (web) | uplink/files.ts:157 | BUILT |
| /dl/<t> GET page, POST download | — (R2) | — | BUILT |
| /files/* (fleetd, uplink key) | — | worker files.ts:100-119; fleetd pullUploads | BUILT |
| Push from fleetd (`{type:'push'}`) | — | fleetd uplink/push.ts:35 → worker uplink.ts:50 | BUILT |

## (a3) Allowlist cross-check

- Every connector ALLOW entry (13) has a handler and a connector tool. BUILT.
- Web ALLOW `mark_seen`: handler exists, but no Worker code sends `mark_seen` on the web channel (only mcp.ts on connector; app/inbox/files never do; opening an item marks seen via issue_open). UNREACHABLE (dead allowlist entry; harmless).
- Other web ALLOW entries (11) each have a Worker caller and a handler. BUILT.
- No Worker action calls anything outside its channel's ALLOW or on NEVER. `LATER` set is empty (dispatch.ts:31).

## (b) Watchdog (watchdog/, STEP-5-PLAN §7 L112-119, BUILD-STATUS L31-35)

| Claim | Code | Verdict |
|---|---|---|
| Probes fleetd socket status, router /status, claude rc | fleet-watchdog.sh: fleetd_probe, router_probe, rc_probe (unit is-active) | BUILT |
| Restarts: fleetd via sudo -M fleet@, router, rc | same file `check` calls; sudoers has both exact lines (`sudo -n -l`: systemctl … fleetd.service, journalctl _UID=114 … -n 20 --no-pager), matches script | BUILT |
| Backoff 3 restarts / 10 min then alert | may_restart, MAX_RESTARTS=3, RESTART_WINDOW=600 | BUILT |
| One alert per incident + recovery | alert() incident files | BUILT |
| POST /watchdog/alert, /watchdog/beat on WATCHDOG_KEY | worker index.ts:24-41, uplink.ts:121-132 | BUILT |
| Beat every 5 min; cron */5 alerts once after 15 min | BEAT_EVERY=300; wrangler.jsonc:12; uplink.ts:33,135 | BUILT |
| fleet-rc.service Restart=always | fleet-rc.service | BUILT |
| BUILD-PLAN row 5: watchdog "deploys or rolls back" | not in script; STEP-5 §7 L119 says deploy/rollback stay manual | NOT BUILT (BUILD-PLAN row 5 overstates) |
| STEP-5 §7: router restarted with `systemctl --user restart llama-router` | script uses llama-server-router.service (the unit that exists) | BUILT; doc name stale |
| "Live since 2026-11-06" (STEP-5 L10) | today: fleet-watchdog.timer and fleet-rc.service are **disabled and inactive**; last watchdog run 2026-11-14 16:44 (journal), before the current boot | UNVERIFIED as live — installed but not running now (owner may have turned it off; if not, the Worker cron will have sent one "host silent" push) |

## (c) `fleet` CLI (fleetd/src/cli/fleet.ts main L301-357; shim fleetd/bin/fleet)

| Command (doc source) | Dispatch | Verdict |
|---|---|---|
| router-key set (DESIGN §8, BUILD-PLAN, STEP-7) | L304 | BUILT |
| token set (DESIGN §8, BUILD-STATUS) | L308 → token-set.ts | BUILT |
| github-token set [--owner] (STEP-7 L352) | L312, owners:true (token-set.ts:77) | BUILT |
| cloudflare-token set (DESIGN) | L316 | BUILT |
| deploy [--allow-dirty] (STEP-5 L44/49/57, STEP-7 L445) — restarts fleetd itself | L328 → deploy/install.ts:246-253 | BUILT |
| deploy stage | L320 | BUILT |
| deploy install | L324 | BUILT |
| project add (+ starter merge.json) | L333, merge-starter.ts | BUILT |
| project remove [--purge] | L341 | BUILT |
| project merge-json get/set/clear | L337 | BUILT |
| project create (STEP-5 L132) | not dispatched | deferred in doc, not claimed — not flagged |
| pause/resume/stop (BUILD-STATUS L15) | absent | known gap, skipped |

No doc tells the owner to run a `fleet …` command that is missing (other than the known pause/resume/stop).

## Doc staleness noticed (no code gap)
- BUILD-PLAN.md row 5 status still "after 4" though step 5 items 1–11 are live/deployed.
- STEP-5-PLAN.md items table L22 says item 10 "built, not deployed", while L46 says deployed 2026-11-06.
- STEP-5-PLAN.md §4 L99 connector list omits upload_link/download_link (code has them).

## Also NOT BUILT
- DESIGN §9 L568: "Configurable, with defaults in policy.json: inbox item expiry, notification-button scopes, link lifetimes." Nothing in fleetd/src/config reads these; constants hard-coded (issue.ts:29 INBOX_RESOLVED_DAYS=7, worker files.ts:15-16 link ms; nonce never expires, issue.ts:181 shortcut). STEP-5 item 12 "after the week", so deferred, but DESIGN states it as fact.

Counts (table rows): BUILT 47 (connector tools 12, web routes/actions 15, allowlist checks 2, watchdog 8, CLI 10). Non-BUILT: 7 (1 PARTIAL, 1 UNREACHABLE, 4 NOT BUILT, 1 UNVERIFIED).
