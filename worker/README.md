# worker/ (agent-only notes)

The fleet's Cloudflare Worker: the claude.ai connector (`/mcp`, OAuth with client metadata documents), Google sign-in at `/authorize` → `/google/callback`, and the uplink fleetd dials (`/uplink`, Durable Object `Uplink`). Design: DESIGN.md §9, §11 channel 4; STEP-5-PLAN.md items 2, 3, 5.

## Settings

| Name | Kind | What |
|---|---|---|
| `BASE` | var | The Worker's origin, `https://cc-orchestrator.example.com` |
| `ALLOWED_EMAILS` | var | Comma-separated Google addresses; empty lets nobody in. Set it in `wrangler.jsonc` or with `--var` at deploy |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | secret | The Google OAuth client (redirect URI `${BASE}/google/callback`) |
| `UPLINK_KEY` | secret | fleetd's bearer key for `/uplink`; unset refuses every uplink |
| `SESSION_KEY` | secret | HMAC key for the web app's session cookie (`fleet_session`, 30 days); unset refuses web sign-in |
| `WATCHDOG_KEY` | secret | The watchdog's bearer key for `/watchdog/*`; distinct from `UPLINK_KEY` |
| `VAPID_PRIVATE_KEY` | secret | The VAPID private key as a JWK in JSON (`{"kty":"EC","crv":"P-256","x","y","d"}`); the public key is derived from it. Make one with `node -e 'crypto.subtle.generateKey({name:"ECDSA",namedCurve:"P-256"},true,["sign"]).then(k=>crypto.subtle.exportKey("jwk",k.privateKey)).then(j=>console.log(JSON.stringify(j)))'` |
| `VAPID_SUBJECT` | var | VAPID contact, `mailto:` or `https:`; the placeholder `mailto:fleet-admin@example.invalid` until the owner picks one |
| `OWNER_GOOGLE_SUB` | var | The Google subject whose subscriptions get watchdog alerts |
| `OAUTH_KV` | KV | The OAuth library's grants and tokens (auto-provisioned on first deploy) |
| `UPLINK` | Durable Object | SQLite-backed (the free plan's only kind), migration `v1` |

## Commands (from `worker/`)

- `npm install --no-workspaces` (its own lockfile; not a root workspace, since the root workspaces feed `fleet deploy stage`)
- `npm run check` (tsc), `npm test` (vitest in workerd via `@cloudflare/vitest-plugin`), `npm run build` (bundle, no upload)
- Deploy: `printf %s "$(sed -n 1p ~/.config/fleet/google-oauth)" | npx wrangler secret put GOOGLE_CLIENT_ID`, the same with line 2 for `GOOGLE_CLIENT_SECRET`, `UPLINK_KEY` from fleetd's key file, then `npx wrangler deploy`. Wrangler is already logged in as the owner.

## Wire

- Uplink frames down: `{ id, channel: 'connector'|'web', google_sub, call, body }`; up: `{ id, ok: true, data }` or `{ id, ok: false, error: { code, message } }`. `{"type":"ping"}` is answered `{"type":"pong"}` by the runtime without waking the object. A new socket closes the old one with 1012. Calls time out after 25 s (`timeout`); with no socket, or when the socket closes, they fail at once as `offline`.
- fleetd's own frames (no `id`): `{ type: 'push', google_sub, title, body, tag?, url? }` sends a Web Push to that person's subscriptions (no reply; failures are logged), and `{ type: 'push_subs', google_sub }` is answered `{ type: 'push_subs', google_sub, count }`.
- Web app: `/app` (signed in: the "Enable notifications" page), `/app/login` (Google sign-in; it shares the redirect URI `/google/callback` with the connector, told apart by a state starting `app.`), `POST /app/subscribe` (session and a JSON content type required), `/app/item/:id` (placeholder until the inbox), `/sw.js` (the service worker).
- Push: RFC 8291 `aes128gcm` and RFC 8292 VAPID ES256, WebCrypto only (`src/push.ts`), TTL 24 h, Urgency high, Topic from the tag. A 404 or 410 drops the subscription. Subscriptions are in the Uplink DO's SQLite (`push_subs`), so watchdog alerts work while fleetd is down.
- Watchdog: `POST /watchdog/beat {at}` (seconds) and `POST /watchdog/alert {service, state: open|resolved, text}`, Bearer `WATCHDOG_KEY`. The cron (`*/5 * * * *`) alerts once per silence of more than 15 minutes, and the next beat sends a recovery.
- Free plan: the DO writes about 288 heartbeat rows a day, plus a few for subscriptions, alerts and silence state, against 100k rows a day. The cron uses 288 of the 100k requests a day. No KV writes are added; KV still holds only OAuth grants.

### Wire, continued
- `/mcp` answers JSON-RPC with one JSON response per POST; notifications get 202. `tools/call` → the uplink on channel `connector`; a failure becomes an `isError` result reading `fleet: <message> (<code>)`.
