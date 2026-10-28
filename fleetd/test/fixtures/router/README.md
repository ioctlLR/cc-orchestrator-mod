Hand-written JSON fixtures for fleetd's router monitor, in the real llama-router
`GET /status` / `GET /v1/models` shape described in STEP-1-PLAN.md §0 ("The real `/status` shape").
The `status-basic`, `-null-slots`, `-loading` and `-stats0` files are placeholders. Do not treat their invented values (footprint keys, lease_queue entries) as verified.

`status-live-2026-10-23.json` (a model serving) and `status-live-2026-10-25.json` (all ten models unloaded) are bodies captured from the live router by item 7c (`npm run test:live`, SPIKE.md §12). They are the verified shape; neither has a lease holder or a loading swap in it.
