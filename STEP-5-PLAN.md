# Step 5 plan: the Worker, the connector, Web Push and the watchdog

## For humans

What changed: 2026-11-06 02:34 -06:00. Items 8, 9 and 11 built, reviewed and committed (not deployed); item 10 blocked on R2. 2026-11-05 23:30 -06:00: first version.
Human section checked: 2026-11-06 02:34 -06:00

**Read this first**

- **Goal:** chat with the fleet from claude.ai (web and Android) before Saturday 2026-11-07 morning, with a watchdog for the remote week. Items 1–7 have been live since 2026-11-06 02:06.
- **New 2026-11-06 02:34: items 8, 9 and 11 are built but not deployed.** All suites pass, and a fresh review's findings are fixed. The fleetd half needs your sudo password, so the Worker waits too and both go out together. Deploy steps are in "Deploying items 8–9" below.
- **Item 11, your rulings (2026-11-06), all built:** fleetd never reads artifacts, so the chat that has one sends the file. `fleet_unseen` no longer marks anything seen, and `fleet_mark_seen` exists at the terminal too. Claude Code denies the claude.ai connector's copies of the mod's tools. You picked "when the mod is attached"; I built it as always, in either mode, since the connector's copy needs fleetd up too. Say if you want it narrower. S1 stands, and DESIGN now says so.
- **Item 10 is blocked:** R2 isn't enabled on the Cloudflare account. Enabling it in the dashboard needs a payment method, even on the free tier. Alternatively, uploads could stream down the uplink with no storage at all. Your choice; nothing is built.
- **Yours to check on the phone after deploying:** that the inbox opens, that a push opens its item, that "Talk to Claude about this" prefills a chat in the Claude Android app, and that an ask's Approve button works.

### The items

| # | Item | Priority | State (2026-11-06 02:34) |
|---|---|---|---|
| 1–7 | Records, Worker, uplink, allowlist, connector tools, Web Push, watchdog | MVP / required | live |
| 8 | Web-app inbox: items, seen-acks, answers, approval buttons, merge report | good to have | built, not deployed |
| 9 | "Talk to Claude about this" link with a nonce | good to have | built, not deployed; Android check is yours |
| 10 | Uploads and downloads through R2 | good to have | blocked: R2 not enabled |
| 11 | Your rulings (above) | good to have | built; DESIGN updated |
| 12 | `policy.json` settings for links and items | after the week | |
| 13 | The second person end to end | after the week | |
| 14 | Step 6: band, pane, `/fleet` commands | after the week | |

### Deploying items 8–9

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
- Allowlists follow DESIGN §11 channel 4. Never on any uplink channel: `token`, `gc`, `pause`, `resume`, `stop`, `project_add`, `attach`, `detach`, `poll_wakes`. **connector:** `create_task`, `status`, `result`, `answer`, `cancel`, `retry`, `unseen`, `parcel_list`, `parcel_read`, plus item 5's `issue` and `mark_seen`. **web:** as built for item 8, see "8–9 and 11 as built" below. `approve` and `deny` are web-only and act for the subject's account (ctx.actingAccount).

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

- `fleet project remove <key>` (owner, 2026-11-06 00:46, not urgent). It is the inverse of `fleet project add` (`project_add`, 2a): it refuses while the project has live pipelines, and decides what happens to fleet's clone and `projects/<key>/` (archive, not delete, by default).

- `fleet project add` writes a starter `merge.json` (owner, 2026-11-06 01:18; G161 asked this). It sets `target` to the repo's default branch, has no CI checks, and prints what it wrote. Ruled (owner, 2026-11-06 01:29): `land` is a PR when the repo has a GitHub remote, and a fast-forward otherwise.
- Accept a short project name in `fleet_assign` when exactly one project matches (proposed 2026-11-06; a phone chat won't type `local/afward/…`).
- `fleet_result` doesn't show a failed attempt's error (the launch error was only in the journal, 2026-11-06).

### Rulings made while building

- **S1 (orchestrator, 2026-11-05 23:35; the owner may veto):** the Worker is the only Web Push sender and the only holder of the VAPID key. The reason: watchdog alerts must work while fleetd is down. fleetd asks for a push with an uplink frame `{type:'push', google_sub, title, body, tag, url}`. Subscriptions live in the Uplink DO's SQLite (`push_subs`). fleetd's store keeps none: fleetd only asks the DO for a count (`push_subs` frame). The owner upheld this on 2026-11-06, and DESIGN §8, §9 and §11 now say so. This overrides §6's "VAPID via web-push in fleetd".
- **S2:** claude.ai sign-in is CIMD-only; DCR is off. The Google step comes after consent (the library's flow). Google's ID token is checked for issuer, audience, expiry and email_verified, but not its signature (it comes straight from Google's token endpoint over TLS, as OIDC allows). The web app and the connector share the one redirect URI `/google/callback`, told apart by a state starting `app.`.
- **S3:** Web Push is implemented in `worker/src/push.ts` (aes128gcm + VAPID ES256). `@pushforge/builder` 2.0.5 was rejected because it sends the legacy `aesgcm` encoding. `VAPID_PRIVATE_KEY` is a JWK, from which the public key is derived. Pushes carry TTL 24 h, Urgency high, and a Topic derived from the tag.
- **S4:** `worker/` has its own lockfile (`npm install --no-workspaces`). Tests run on `@cloudflare/vitest-plugin` 1.6.0, which replaced the deprecated vitest-pool-workers.
- Worker secrets: `UPLINK_KEY`, `WATCHDOG_KEY`, `SESSION_KEY`, `VAPID_PRIVATE_KEY`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`. Vars: `ALLOWED_EMAILS`, `OWNER_GOOGLE_SUB`, `VAPID_SUBJECT`.

### 8–9 and 11 as built (2026-11-06)

- **fleetd** (`socket/handlers/issue.ts`): these are the uplink's own calls, `issue { id, nonce? }`, `issue_open { id }`, `issues {}` and `issue_link { id }`; `mark_seen` is now also on the Unix socket (`buildCalls`).
  - `pendingOf` lists what waits on the issue's person in its top-root tree: asks `routed_to` them, open `user`-rung questions routed to them, and `needs-approval` user checks of their pipelines. The handlers `approve`, `deny` and `answer` stay authoritative.
  - The web allowlist is `approve`, `deny`, `answer`, `mark_seen`, `issue_open`, `issues`, `issue_link` and `result`. `result` is the merge report: the Worker calls it for the issue's root only when a check is pending. `push_subscribe` is gone (S1).
- **Seen state:** `SeenRepo.peek` only. `SeenRepo.mark` moves the per-account cursor, so it also marks older items of the same kind seen. `markIssue` writes `issue_seen` (migration 9), so opening one item marks only it. With a fixed cursor, the first page repeats until something is marked seen (shortcut noted in `seen.ts`).
- **Push buttons:** an ask's push carries `ask` only while exactly one ask is pending in the tree. The review found that `Gate.sweep` raises asks oldest first after an age, so "the newest pending ask" could be one the notice doesn't describe. The service worker's Approve button sends `approve { ask }`, which `parseAct` turns into scope `once`.
- **Chat link:** `chatUrl(id, nonce)` puts only fleetd's values inside `<fleetMessage>`. A title can carry agent text, and the wrapper vouches for its contents, so the model reads the title from `fleet_issue`'s fenced answer. The nonce is one per issue, minted on first use, and never expires (shortcut until item 12).
- **Known and accepted:** opening an item is a GET that marks it seen, so a cross-site top-level link can clear an unseen mark and do nothing more (shortcut noted in `app.ts`). `/app/act` needs JSON, a same-origin `Origin` and the session cookie.
- **Mod:** `connectorTwin` in `mode.ts` denies `mcp__claude_ai_fleet__<name>` for any `<name>` in `TOOL_SCHEMAS`, in either mode and for subagents too. `fleet_issue` has no mod twin and passes when the mode is off.
- **Item 10 options for the owner:** (a) R2, as designed, after enabling it in the dashboard; (b) chunked frames down the uplink while fleetd is connected, with no storage, refused when fleetd is offline (check the Workers WebSocket message-size limit first; not verified here).
- **Pending items are matched by top root on both sides:** a user check raises its issue on its own pipeline's root (`templates/plain.ts`), while asks and completions raise theirs on the top root. One pipeline tree can therefore have two issues, which DESIGN §9's "one issue per top-level pipeline" doesn't intend. That predates this change and is not fixed here.
- **Tests at the final commit:** fleetd 6063/0 (full suite on the final code), integration 10/0, mod 489/0, Worker 24/0.
