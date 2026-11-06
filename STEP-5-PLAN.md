# Step 5 plan: the Worker, the connector, Web Push and the watchdog

## For humans

What changed: 2026-11-05 23:30 -06:00. First version, from the owner's priorities after spikes A and B (SPIKE.md §17).
Human section checked: 2026-11-05 23:30 -06:00

**Read this first**

- **Goal:** chat with the fleet from claude.ai (web and Android) before Saturday 2026-11-07 morning, with a watchdog for the remote week. The second person's side and step 6 come after the week.
- **Order (owner, 2026-11-05 23:25):** items 1–5 are the MVP; item 6 (Web Push) is required because this is a trial-by-fire deployment; item 7 (the watchdog) was ruled part of step 5 on 2026-11-05; items 8–11 are good to have; item 12 can wait until after the week; items 13–14 come after the week.
- **Needs you now:** a Google OAuth client (item 2, steps below). Later: the NOPASSWD sudo rule for the watchdog (item 7).
- **Decided:** settings live as proposed (below); deploys use pinned wrangler, already logged in; the heartbeat is stored in the uplink's Durable Object, beats every 5 minutes and alerts after 15.
- **Status 2026-11-06 02:06:** items 1–7 are live and tested: the connector on web and Android, Web Push, the first task, the watchdog's dead-man's switch, and the way in through `claude rc`. A new session takes items 8–11.
- **Item 11 rulings (owner, 2026-11-06):**
  - Artifacts: fleetd never reads one. The chat that has it materializes it: a Claude Code chat reads it with its Artifact tool and sends the file in the parcel; a claude.ai chat uses `fleet_upload_link` (item 10). A bare artifact URL is stored as a link only.
  - Connector tools in Claude Code: the client mod's allowlist guard denies `mcp__claude_ai_fleet__*` while the mod is attached, with a reason naming the matching `fleet_*` tool.
  - `fleet_unseen`: follow DESIGN §10. Reading leaves the seen state alone everywhere; the terminal mod gets `fleet_mark_seen` too.
  - S1 stands (owner, 2026-11-06): the Worker is the only push sender and its Durable Object holds the subscriptions; DESIGN §8/§9 are amended to match.

### The items

| # | Item | Priority |
|---|---|---|
| 1 | Records: SPIKE §17, DESIGN §15, this plan | MVP (done) |
| 2 | Worker skeleton: `worker/` workspace, claude.ai sign-in (CIMD), Google sign-in, two-address allowlist | MVP |
| 3 | Uplink: Durable Object (hibernating WebSocket), fleetd's outbound client, "fleet offline" | MVP |
| 4 | fleetd's per-channel allowlist, the account from the Google subject | MVP |
| 5 | Connector tools over the uplink: the terminal set plus `fleet_issue` and `fleet_mark_seen` | MVP |
| 6 | Web Push: VAPID keys, a subscribe page, subscriptions in fleetd's store, a push per issue | required |
| 7 | Watchdog: host unit, restarts, logs, `claude rc` launch, alerts, heartbeat | required |
| 8 | Web-app inbox: items, seen-acks, answers, approval buttons, merge report | good to have |
| 9 | "Talk to Claude about this" link with a nonce (spike first) | good to have |
| 10 | Uploads and downloads through R2 | good to have |
| 11 | Your two rulings (above) | good to have |
| 12 | `policy.json` settings for links and items | after the week |
| 13 | The second person end to end | after the week |
| 14 | Step 6: band, pane, `/fleet` commands | after the week |

### What you set up for item 2: the Google OAuth client

1. Open Google's console at <https://console.cloud.google.com/apis/credentials>. Create or pick a project (any name, such as `fleet`), then **Create credentials → OAuth client ID**, type **Web application**. The client is Google's because the web app and connector sign in with Google (DESIGN §9).
2. Authorized redirect URI: `https://cc-orchestrator.example.com/google/callback`.
3. If Google asks for a consent screen, choose External, in Testing, with your two addresses as test users.
4. Save the client ID and secret, one per line, to `~/.config/fleet/google-oauth` (mode 600). I put them into the Worker as secrets and never print them.

### Where settings live (owner, 2026-11-05)

- **fleetd side:** `~/.config/fleet/worker.json` holds the Worker's URL. The uplink key, the VAPID private key and the watchdog key are secret files beside the account tokens. Push subscriptions are kept in fleetd's store.
- **Worker side:** wrangler secrets. The two-address Google allowlist is a Worker variable, because the Worker does the sign-in.

<!-- agents: read the whole file. Humans can stop here. -->

## Agent detail

### 2. The Worker skeleton

- `worker/` becomes a root npm workspace, `fleet` on workers.dev (`https://cc-orchestrator.example.com`), built on spike B's code (scratchpad `spike-b/src/index.ts`). Pinned versions: wrangler 4.158.0, `@cloudflare/workers-oauth-provider` 1.2.4. Compatibility flags: `nodejs_compat` and `global_fetch_strictly_public`, which CIMD needs.
- One `OAuthProvider`, `apiRoute` `/mcp`. CIMD on and DCR off: claude.ai used CIMD (SPIKE §17), and DCR is deprecated in MCP 2026-07-28. Turn DCR back on only if a client needs it.
- `/authorize` sends the person through Google (`docs/upstream-sign-in.md` in the library), checks that the verified email is on the allowlist variable, then shows the consent page. `props = { google_sub, email }`. The account mapping lives in fleetd (item 4), not in the Worker.
- The web app's own session (items 6 and 8) uses the same Google sign-in and a signed, HttpOnly, SameSite=Lax cookie. It has no tokens of its own.
- KV (`OAUTH_KV`) holds only the library's grants and tokens, a few writes per sign-in or refresh. The free plan allows 1,000 writes a day, which is ample.
- The MCP endpoint keeps spike B's shape: one JSON response per POST, no SSE. It answers `server/discover` with -32601 (seen in the spike, harmless) and `ping` with `{}`.

### 3. The uplink

- A Durable Object `Uplink` (SQLite-backed, the free plan's only kind) with a single instance, `idFromName('fleet')`. fleetd dials `wss://…/uplink` with `Authorization: Bearer <uplink key>`. The Worker compares it in constant time with the `UPLINK_KEY` secret. The DO accepts with `ctx.acceptWebSocket` (Hibernation; without it the socket costs about 11,000 GB-s a day against the 13,000 allowed).
- Frames are JSON: `{ id, channel: 'connector'|'web', google_sub, call, body }` going down, and `{ id, ok, data | error }` coming up. The DO keeps pending ids in memory with a 25 s timeout, under the Worker's limits. With no socket, it answers `fleet offline` at once (DESIGN §9).
- On the fleetd side, `fleetd/src/uplink/client.ts` uses Node 22's global `WebSocket` and reconnects with backoff (1 s doubling to 60 s, with jitter). It sends an application ping every 30 s, since hibernation keeps idle sockets. With no `worker.json`, the uplink is off.

### 4. The per-channel allowlist

- `fleetd/src/uplink/dispatch.ts` reuses server.ts's route table from step 6 onward. The ctx carries an in-memory attachment `{ account, project: null }`, never stored. Handlers read only `.account` and `.project` from the attachment (common.ts `attachmentAccount`, create-task.ts, parcel-import.ts), so no handler changes.
- The account comes from `google_sub` through a mapping in account config (`accounts/<a>.toml` key `google_sub`, the fold-in's name, DESIGN §15 D-P8). An unknown subject is refused.
- Allowlists follow DESIGN §11 channel 4. Never on any uplink channel: `token`, `gc`, `pause`, `resume`, `stop`, `project_add`, `attach`, `detach`, `poll_wakes`. **connector:** `create_task`, `status`, `result`, `answer`, `cancel`, `retry`, `unseen`, `parcel_list`, `parcel_read`, plus item 5's `issue` and `mark_seen`. **web:** `approve`, `deny`, `answer`, `mark_seen`, `issue`, `issues`, `push_subscribe`. `approve` and `deny` are web-only and act for the subject's account (ctx.actingAccount).

### 5. Connector tools

- Tool names and descriptions follow DESIGN §10 (`fleet_assign`, `fleet_status`, `fleet_result`, `fleet_answer`, `fleet_cancel`, `fleet_retry`, `fleet_unseen`, `fleet_parcel_list`, `fleet_parcel_read`, `fleet_issue`, `fleet_mark_seen`). Worker and repo text in results is wrapped as data. Reuse the mod's `neutralize`/`DATA_OPEN` from mod/hooks/client, or move them to a shared place.
- `fleet_assign` with no `project`: the Haiku project choice (DESIGN §9, §10), asking the person when there is no clear answer. The reply names the commit the pipeline starts from.
- `fleet_issue(id)` returns the issue's history. Its nonce check waits for item 9.

### 6. Web Push

- VAPID via `web-push` (npm), pinned, in fleetd. Subscriptions go in a new store table (migration) keyed by account. The service worker and subscribe page are served by the Worker, after Google sign-in.
- fleetd pushes on each new or updated issue, with the issue's title and a link to the web app (item 8 builds the page; before it, a plain read-only item view). The push `tag` is the issue id (DESIGN §9). A 404 or 410 from the push service drops the subscription.

### 7. The watchdog

- It runs as the owner's own user unit, outside the fleet, with the owner's full login environment, so `claude rc` sees mod tools (SPIKE §17 A). It checks fleetd's socket (`status`), the router (`/status`) and the `claude rc` process.
- It restarts fleetd with `sudo systemctl --user -M fleet@ restart fleetd` (needs the NOPASSWD rule, limited to that form), the router with `systemctl --user restart llama-router`, and `claude rc` itself. Backoff: 3 restarts in 10 minutes, then it stops and alerts. One alert per incident, and a recovery message when it clears.
- Alerts are `POST /watchdog/alert` with its own `WATCHDOG_KEY`. The Worker sends a Web Push to the owner's subscriptions. The Worker keeps a copy of the owner's push subscriptions so that alerts work while fleetd is down: fleetd mirrors them over the uplink on change.
- The heartbeat is `POST /watchdog/beat` every 5 minutes; the DO stores `last_beat` in SQLite. A cron trigger checks every 5 minutes and alerts once when `last_beat` is older than 15 minutes.
- `claude rc` lifetime (code.claude.com/docs/en/remote-control, read 2026-11-06): no idle expiry is documented. In server mode, the process **exits after about 10 minutes of network outage**, and `fleet-rc.service`'s `Restart=always` brings it back. A process that runs on but can't be reached is not covered: undocumented, and not seen yet. **Owner, 2026-11-06 01:41: keep it as is.** `claude rc` is the way in when fleetd dies, so a fleetd restart never restarts it, and no remote restart button is added; waiting a few minutes is acceptable.
- Deploy and rollback stay manual through `claude rc` for now (the owner's capability list). The watchdog runs only fixed commands.

### Owner todos outside step 5

- `fleet project remove <key>` (owner, 2026-11-06 00:46, not urgent). It is the inverse of `fleet project add` (`project_add`, 2a): it refuses while the project has live pipelines, and decides what happens to fleet's clone and `projects/<key>/` (archive, not delete, by default).

- `fleet project add` writes a starter `merge.json` (owner, 2026-11-06 01:18; G161 asked this). It sets `target` to the repo's default branch, has no CI checks, and prints what it wrote. Ruled (owner, 2026-11-06 01:29): `land` is a PR when the repo has a GitHub remote, and a fast-forward otherwise.
- Accept a short project name in `fleet_assign` when exactly one project matches (proposed 2026-11-06; a phone chat won't type `local/afward/…`).
- `fleet_result` doesn't show a failed attempt's error (the launch error was only in the journal, 2026-11-06).

### Rulings made while building

- **S1 (orchestrator, 2026-11-05 23:35; the owner may veto):** the Worker is the only Web Push sender and the only holder of the VAPID key. The reason: watchdog alerts must work while fleetd is down. fleetd asks for a push with an uplink frame `{type:'push', google_sub, title, body, tag, url}`. Subscriptions live in the Uplink DO's SQLite (`push_subs`). fleetd's store keeps none for now, which deviates from the 2026-11-05 ruling "subscriptions are state in fleetd's store": fleetd only asks the DO for a count (`push_subs` frame). Revisit with item 8. This overrides §6's "VAPID via web-push in fleetd".
- **S2:** claude.ai sign-in is CIMD-only; DCR is off. The Google step comes after consent (the library's flow). Google's ID token is checked for issuer, audience, expiry and email_verified, but not its signature (it comes straight from Google's token endpoint over TLS, as OIDC allows). The web app and the connector share the one redirect URI `/google/callback`, told apart by a state starting `app.`.
- **S3:** Web Push is implemented in `worker/src/push.ts` (aes128gcm + VAPID ES256). `@pushforge/builder` 2.0.5 was rejected because it sends the legacy `aesgcm` encoding. `VAPID_PRIVATE_KEY` is a JWK, from which the public key is derived. Pushes carry TTL 24 h, Urgency high, and a Topic derived from the tag.
- **S4:** `worker/` has its own lockfile (`npm install --no-workspaces`). Tests run on `@cloudflare/vitest-plugin` 1.6.0, which replaced the deprecated vitest-pool-workers.
- Worker secrets: `UPLINK_KEY`, `WATCHDOG_KEY`, `SESSION_KEY`, `VAPID_PRIVATE_KEY`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`. Vars: `ALLOWED_EMAILS`, `OWNER_GOOGLE_SUB`, `VAPID_SUBJECT`.
