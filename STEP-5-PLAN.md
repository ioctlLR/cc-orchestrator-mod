# Step 5 plan: the Worker, the connector, Web Push and the watchdog

## For humans

What changed: 2026-11-15 12:13 -06:00. Built, not deployed: claude.ai chats can send parcels (text, links, files by content; an artifact as a file) and import them (`fleet_parcel_send`, `fleet_parcel_import`). 2026-11-10 21:00 -06:00. Built, not deployed: a "What's running" page in the web app (`/app/fleet`, linked from the inbox) with each open pipeline, its unfinished nodes and a Cancel button; the web channel now allows `status` and `cancel`. 2026-11-08 15:34 -06:00. Built, not deployed: each task's project in `fleet_status` and inbox items; `fleet project add` writes a starter `merge.json`; `fleet project remove`. `fleet project create` is deferred: you make the repo by hand. 2026-11-06 23:35 -06:00. Your phone checklist results are under the checklist; Dismiss's 7-day resolved listing and "show each task's project" wait on your answers; reboot test passed; Worker redeployed. 20:27 -06:00. The empty `esa-profiles.json` (Owner todos) is fixed in config.example from the model role bench; copy commands there. 08:05: A Dismiss button on inbox items (not deployed). The deployed `esa-profiles.json` is empty, so no local agent type loads; the fix waits for the 13:00 config and prompts session, and the Ask test with it. 07:35: The two owner todos are built (short project names, launch errors in `fleet_result`); the R2 bucket and its expiry rules exist. 07:20: item 10 built on your rulings (not deployed); items 8, 9 and 11 deployed by you. 2026-11-06 02:34 -06:00: items 8, 9 and 11 built, reviewed and committed; item 10 blocked on R2. 2026-11-05 23:30 -06:00: first version.
Human section checked: 2026-11-15 12:13 -06:00

**Read this first**

- **Goal:** chat with the fleet from claude.ai (web and Android) before Saturday 2026-11-07 morning, with a watchdog for the remote week. Items 1–7 have been live since 2026-11-06 02:06.
- **New 2026-11-06 07:20: item 10 is built, not deployed.** A claude.ai chat hands out one-time links: an upload page whose file becomes a parcel, and a download of a parcel's file or a task's artifact. Your rulings: 100 MB a file, upload links last 1 hour, download links 24 hours, unpulled uploads are kept 7 days, and an upload is a parcel to the asker unless the chat names someone. Deploy steps are in "Deploying item 10" below. Items 8, 9 and 11 are deployed (you, 2026-11-06).
- **Item 11, your rulings (2026-11-06), all built:** fleetd never reads artifacts, so the chat that has one sends the file. `fleet_unseen` no longer marks anything seen, and `fleet_mark_seen` exists at the terminal too. Claude Code denies the claude.ai connector's copies of the mod's tools. You picked "when the mod is attached"; I built it as always, in either mode, since the connector's copy needs fleetd up too. Say if you want it narrower. S1 stands, and DESIGN now says so.
- **Yours to check on the phone:** the list under "Your testing checklist" below.

### The items

| # | Item | Priority | State (2026-11-06 07:20) |
|---|---|---|---|
| 1–7 | Records, Worker, uplink, allowlist, connector tools, Web Push, watchdog | MVP / required | live |
| 8 | Web-app inbox: items, seen-acks, answers, approval buttons, merge report | good to have | deployed; phone checks are yours |
| 9 | "Talk to Claude about this" link with a nonce | good to have | deployed; Android check is yours |
| 10 | Uploads and downloads through R2 | good to have | built, not deployed |
| 11 | Your rulings (above) | good to have | built; DESIGN updated |
| 12 | `policy.json` settings for links and items | after the week | |
| 13 | The second person end to end | after the week | |
| 14 | Step 6: band, pane, `/fleet` commands | after the week | |
| 15 | Secure storage for the fleet's secrets (signing keystores first, DESIGN §15 D-P10; then the tokens and keys now in files under `~/.config/fleet`) | after the week | owner todo, 2026-11-06 |

### Your testing checklist

1. The inbox opens on the phone, and a push opens its item.
2. "Talk to Claude about this" prefills a chat in the Claude Android app.
3. An ask's Approve button works, from the notification and from the item page.
4. After deploying item 10: in a claude.ai chat, ask for an upload link, upload a file from the phone, and see the parcel arrive (`fleet_parcel_list`). Then ask for a download link for that file and download it. Opening a link only shows a page; the upload or the Download button uses it up.
5. In a claude.ai chat, assign with a short project name (`fleet-s5` for `local/afward/fleet-s5`). It works when exactly one of your projects ends in that name; with several it asks which.
6. `fleet_result` on a task whose launch failed shows the error under `attempts`. Only launch failures recorded after this deploy carry it.
7. After the Dismiss deploy: an item with nothing waiting on you has a Dismiss button. It resolves the item and returns to the inbox, where it shows "resolved" and drops out after 7 days.
8. Held until after the 13:00 session (owner, 2026-11-06): the Ask test, an implementer task on `local/afward/fleet-s5` running `npm publish --dry-run` (grey, so it asks; the sandbox has no network). It needs `esa-profiles.json` first.

**Results (owner, 2026-11-06):** 1, 2 and 3 pass; 6 looks right; 8 passed on 2026-11-06 (pipeline 8). 5 still needs a test task; the suffix rule stands (owner, 2026-11-08), so test it with `roadtohighcrest`. 7: Dismiss resolves the item, but a resolved item stays in the list with a "resolved" badge for 7 days (`INBOX_RESOLVED_DAYS`), which reads as "did something"; how to show resolved items is the owner's call. Ruled 2026-11-08: hidden behind "Show resolved (n)"; built in the Worker (d696f29) and deployed 2026-11-08. The reboot test passed, and the Worker was redeployed with Dismiss. Ruled 2026-11-08: each task's project shows on inbox items (list and page) and in `fleet_status` (a list of open pipelines); built (b2ff8c4), not deployed: it needs fleetd, the mod and the Worker.

### Deploying Dismiss

`fleetd/bin/fleet deploy`, the fleetd restart, then `worker/deploy.sh`, as for item 10. No store migration.

### Deploying item 10 (done 2026-11-06)

1. Done 2026-11-06 07:27: the bucket `fleet-files` with rules `up-7d` (up/, 7 days) and `dl-1d` (dl/, 1 day).
2. `fleetd/bin/fleet deploy` (asks for your sudo password), then `sudo systemctl --user -M fleet@ restart fleetd.service`. This store migration (10, `attempts.error`) can't be undone, so an older release refuses the new store.
3. `worker/deploy.sh` (no `--secrets`).
4. Reconnect the claude.ai connector, or start a new chat, so it lists the two new tools.

### Deploying items 8–9 (done 2026-11-06)

Run these in order from the repo, on the latest `build/step-2` commit:

1. `fleetd/bin/fleet deploy`. It asks for your sudo password, for `sudo -u fleet`.
2. `sudo systemctl --user -M fleet@ restart fleetd.service`. This store migration (9) can't be undone, so an older release refuses the new store.
3. `worker/deploy.sh` (no `--secrets`).
4. Restart Claude Code sessions, including `claude rc` (`systemctl --user restart fleet-rc.service`), so they load the new mod. `fleet@fleet-local` reads from `mod/` in this repo, so nothing needs installing. After that, `mcp__claude_ai_fleet__*` calls are denied in Claude Code.

If you deploy only the Worker, the inbox shows an error until fleetd is updated. Pushes still arrive.

### What you set up for item 2: the Google OAuth client

1. Open Google's console at <https://console.cloud.google.com/apis/credentials>. Create or pick a project (any name, such as `fleet`), then **Create credentials → OAuth client ID**, type **Web application**. The client is Google's because the web app and connector sign in with Google (DESIGN §9).
2. Authorized redirect URI: `https://cc-orchestrator.example.com/google/callback`.
3. If Google asks for a consent screen, choose External, in Testing, with your two addresses as test users.
4. Save the client ID and secret, one per line, to `~/.config/fleet/google-oauth` (mode 600). I put them into the Worker as secrets and never print them.

### Where settings live (owner, 2026-11-05)

- **fleetd side:** `~/.config/fleet/worker.json` holds the Worker's URL. The uplink key, the VAPID private key and the watchdog key are secret files beside the account tokens. Push subscriptions live in the Worker's Durable Object (ruling S1).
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
- Allowlists follow DESIGN §11 channel 4. Never on any uplink channel: `token`, `gc`, `pause`, `resume`, `stop`, `project_add`, `project_remove`, `attach`, `detach`, `poll_wakes`. **connector:** `create_task`, `status`, `result`, `answer`, `cancel`, `retry`, `unseen`, `parcel_list`, `parcel_read`, `parcel_send` and `parcel_import` (2026-11-15), plus item 5's `issue` and `mark_seen`. **web:** as built for item 8, see "8–9 and 11 as built" below. `approve` and `deny` are web-only and act for the subject's account (ctx.actingAccount).

### 5. Connector tools

- Tool names and descriptions follow DESIGN §10 (`fleet_assign`, `fleet_status`, `fleet_result`, `fleet_answer`, `fleet_cancel`, `fleet_retry`, `fleet_unseen`, `fleet_parcel_list`, `fleet_parcel_read`, `fleet_issue`, `fleet_mark_seen`). Worker and repo text in results is wrapped as data. Reuse the mod's `neutralize`/`DATA_OPEN` from mod/hooks/client, or move them to a shared place.
- `fleet_assign` with no `project`: the Haiku project choice (DESIGN §9, §10), asking the person when there is no clear answer. The reply names the commit the pipeline starts from.
- `fleet_issue(id, nonce?)` returns the issue's history; the nonce check is item 9's ("8–9 and 11 as built" below).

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

- **Found 2026-11-06 08:00: `~fleet/.config/fleet/esa-profiles.json` is `{}`.** Every local type names a missing profile (`flash`, `implement`, `fix`), so `checkAgents` drops all 7 of them and only the Anthropic types load. O7.3 copied `.profiles` from the owner's ESA config, which now has only `implement` (Qwen3.8-27B) and `scaffold` (Flash-Next). This is for the 13:00 config and prompts session (owner). Only `implementer` has grey entries, and Anthropic types write only to their artifacts dir, so no task can raise an ask until it is fixed.
  - **Fixed in config.example, 2026-11-06 20:27 -06:00** (owner's rulings on the model role bench; DESIGN §4 and §12). The profiles are the bench's 10 plus `qa`, all software types on Qwen3.8-27B; test-writer, reviewer, triage and qa-runner now name `test-write`, `review`, `triage` and `qa`, and `flash` is gone. `endpoints.json`: 27B `max_parallel` 2, `Qwen3.8-Flash-Next-Q4` and Gemma-4-31B at `max_parallel` 1. To apply, after `fleet deploy` of this commit:
    ```
    R=~fleet/.local/share/fleet/current/config.example; C=~fleet/.config/fleet
    sudo -u fleet cp $R/esa-profiles.json $C/
    for t in test-writer reviewer triage qa-runner; do sudo -u fleet cp $R/agents/$t.json $C/agents/; done
    sudo -u fleet diff $R/endpoints.json $C/endpoints.json   # copy it over too if the only differences are the model entries
    ```
    Then restart fleetd (`sudo systemctl --user -M fleet@ restart fleetd`): it reads `esa-profiles.json` and `endpoints.json` only at start (`RESTART_FILES`, `fleetd/src/daemon/wire.ts`).
- `fleet project create` (offered 2026-11-06, not asked for): fleetd cannot create GitHub repos. Its fine-grained tokens have no Administration permission and agents never hold one. Deferred (owner, 2026-11-08): the owner makes the repo on GitHub, widens the account's existing token to it, and runs `fleet project add` on a clone. Building it later needs a broader token, which is a DESIGN change.

- `fleet project remove <key> [--purge]` (owner, 2026-11-06 00:46; archive ruled 2026-11-08). Built 2026-11-08 (`project_remove`, acting like `project_add`; src/git/project-remove.ts): 409 while an open pipeline belongs to the project; moves the bare clone, `<key>.json` and `<key>.merge.json` to `~/.cache/fleet/archive/<key>/<stamp>/` (`--purge` deletes them); deletes `pkg/<key>` (a Gradle `ro/` is made writable first) and any leftover `worktrees/<key>`; the CLI then removes the checkout's remote `fleet` when it is exactly `fleet::<key>`.

- `fleet project add` writes a starter `merge.json` (owner, 2026-11-06 01:18; G161 asked this). It sets `target` to the repo's default branch, has no CI checks, and prints what it wrote. Ruled (owner, 2026-11-06 01:29): `land` is a PR when the repo has a GitHub remote, and a fast-forward otherwise. Built 2026-11-08: the CLI drafts it from the checkout (src/cli/merge-starter.ts; fleetd never reads the checkout), fleetd checks it against MergeSchema and writes it only when the project has none (`merge: written | kept` in the answer). The fast-forward is `land: build`, whose schema needs a `build`; with no command found, `unit_test` and `build` are commands that fail naming the file to edit. Ecosystems come from lock files (npm, pnpm, cargo, uv, pip) and a `gradlew` at the top or under `android/`, which also sets `gradle.root`, the APK `outputs` and an `assembleDebug` build.
- Built 2026-11-06 07:35: a short project name in `fleet_assign` on the connector (`dispatch.ts`: the account's one key equal to it or ending in `/<it>`, any case; several → bad_request naming them; none → passed on unchanged, so create_task refuses it as before). The terminal is unchanged, since it has a working directory.
- Built 2026-11-06 07:35: `fleet_result`'s `data.attempts` lists each attempt's state, outcome, failure, error_class and `error`. `error` (migration 10) is set by the scheduler when a launch throws and is not an outage; other failures still have no text of their own.

### Rulings made while building

- **S1 (orchestrator, 2026-11-05 23:35; the owner may veto):** the Worker is the only Web Push sender and the only holder of the VAPID key. The reason: watchdog alerts must work while fleetd is down. fleetd asks for a push with an uplink frame `{type:'push', google_sub, title, body, tag, url}`. Subscriptions live in the Uplink DO's SQLite (`push_subs`). fleetd's store keeps none: fleetd only asks the DO for a count (`push_subs` frame). The owner upheld this on 2026-11-06, and DESIGN §8, §9 and §11 now say so. This overrides §6's "VAPID via web-push in fleetd".
- **S2:** claude.ai sign-in is CIMD-only; DCR is off. The Google step comes after consent (the library's flow). Google's ID token is checked for issuer, audience, expiry and email_verified, but not its signature (it comes straight from Google's token endpoint over TLS, as OIDC allows). The web app and the connector share the one redirect URI `/google/callback`, told apart by a state starting `app.`.
- **S3:** Web Push is implemented in `worker/src/push.ts` (aes128gcm + VAPID ES256). `@pushforge/builder` 2.0.5 was rejected because it sends the legacy `aesgcm` encoding. `VAPID_PRIVATE_KEY` is a JWK, from which the public key is derived. Pushes carry TTL 24 h, Urgency high, and a Topic derived from the tag.
- **S4:** `worker/` has its own lockfile (`npm install --no-workspaces`). Tests run on `@cloudflare/vitest-plugin` 1.6.0, which replaced the deprecated vitest-pool-workers.
- Worker secrets: `UPLINK_KEY`, `WATCHDOG_KEY`, `SESSION_KEY`, `VAPID_PRIVATE_KEY`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`. Vars: `ALLOWED_EMAILS`, `OWNER_GOOGLE_SUB`, `VAPID_SUBJECT`.

### 8–9 and 11 as built (2026-11-06)

- **fleetd** (`socket/handlers/issue.ts`): these are the uplink's own calls, `issue { id, nonce? }`, `issue_open { id }`, `issues {}` and `issue_link { id }`; `mark_seen` is now also on the Unix socket (`buildCalls`).
  - `pendingOf` lists what waits on the issue's person in its top-root tree: asks `routed_to` them, open `user`-rung questions routed to them, and `needs-approval` user checks of their pipelines. The handlers `approve`, `deny` and `answer` stay authoritative.
  - The web allowlist is `approve`, `deny`, `answer`, `mark_seen`, `issue_open`, `issues`, `issue_link` and `result`. `result` carries a check's report: the Worker calls it for the pending check's task with `artifact: 'report'` (fleetd's `runners/check-report.ts`, 2026-11-09). `push_subscribe` is gone (S1).
- **Seen state:** `SeenRepo.peek` only. `SeenRepo.mark` moves the per-account cursor, so it also marks older items of the same kind seen. `markIssue` writes `issue_seen` (migration 9), so opening one item marks only it. With a fixed cursor, the first page repeats until something is marked seen (shortcut noted in `seen.ts`).
- **Push buttons:** an ask's push carries `ask` only while exactly one ask is pending in the tree. The review found that `Gate.sweep` raises asks oldest first after an age, so "the newest pending ask" could be one the notice doesn't describe. The service worker's Approve button sends `approve { ask }`, which `parseAct` turns into scope `once`.
- **Chat link:** `chatUrl(id, nonce)` puts only fleetd's values inside `<fleetMessage>`. A title can carry agent text, and the wrapper vouches for its contents, so the model reads the title from `fleet_issue`'s fenced answer. The nonce is one per issue, minted on first use, and never expires (shortcut until item 12).
- **Known and accepted:** opening an item is a GET that marks it seen, so a cross-site top-level link can clear an unseen mark and do nothing more (shortcut noted in `app.ts`). `/app/act` needs JSON, a same-origin `Origin` and the session cookie.
- **Mod:** `connectorTwin` in `mode.ts` denies `mcp__claude_ai_fleet__<name>` for any `<name>` in `TOOL_SCHEMAS`, in either mode and for subagents too. `fleet_issue` has no mod twin and passes when the mode is off.
- **Item 10 options (settled 2026-11-06: R2, as designed):** the alternative was chunked frames down the uplink with no storage, refused while fleetd is offline.
- **Pending items are matched by top root on both sides:** a user check raises its issue on its own pipeline's root (`templates/plain.ts`), while asks and completions raise theirs on the top root. One pipeline tree can therefore have two issues, which DESIGN §9's "one issue per top-level pipeline" doesn't intend. That predates this change and is not fixed here.
### Dismiss as built (2026-11-06)

- `issue_dismiss { id }` (web only, `issue.ts`): own issue, open, nothing in `pendingOf` → `issues.resolve` and `markIssue` in one transaction; otherwise conflict. The item page shows the button only on an open item with nothing pending. Nothing resolved a completion issue before this, so the inbox only grew.

### 10 as built (2026-11-06)

- **Worker** (`worker/src/files.ts`): links are `seal`ed with `SESSION_KEY` and carry `k: 'up' | 'dl'`, so neither works as the other or as a session. Single use is the Uplink DO's `used_links` table (`useOnce`), spent only by the upload PUT and the download POST. A GET only shows a page, because chat apps and phones prefetch links. The download POST answers 409 "not ready" without spending the link until the object exists. `/files/*` is fleetd's, on the uplink key: list `up/`, get, PUT under `dl/` only, DELETE under `up/` only. The R2 binding is `FILES`, bucket `fleet-files`. Nothing in the Worker deletes `dl/` objects; the 1-day rule does.
- **fleetd** (`fleetd/src/uplink/files.ts`): `upload_link` and `download_link` are on the connector allowlist, `upload_done` on the web one. File bytes never ride the uplink (frames over 1 MiB are dropped, calls time out at 25 s). `download_link` PUTs to `/files/<key>` and answers after at most 15 s with `ready`. The pull runs on `upload_done` and on each uplink connect, one at a time. Each upload becomes a parcel from the uploader (its `google_sub`) to the link's `to`, written by `writeParcel` (split out of `parcel_send`), then is deleted. The 100 MB cap is the uploads' own; `policy.parcel_caps` (50 MB a file by default) still governs `parcel_send`. A self-parcel's arrival issue reads "Your upload arrived".
- **Shortcuts:** a failed R2 put still spends the upload link; a failed delete after the pull makes a second parcel on the next pull; an upload whose uploader or recipient is unknown is skipped and left for the 7-day rule. Each is noted in the code.
- **Reachable from claude.ai since 2026-11-15 12:13 -06:00:** `parcel_send` and `parcel_import` are on the connector allowlist (owner's ruling, DESIGN §10), so an uploaded parcel can be imported from a claude.ai chat too, naming the project. Until then it was imported from a terminal chat.
- **Tests at Dismiss's commit:** fleetd 6070/0 (4 skipped), Worker 32/0; integration 56/0 at the todos' commit; the mod is unchanged.
