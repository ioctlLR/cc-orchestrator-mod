#!/usr/bin/env bash
# Deploy the fleet Worker. Personal values stay out of git: vars come from ~/.config/fleet/worker-vars
# (KEY=value lines: ALLOWED_EMAILS, VAPID_SUBJECT, OWNER_GOOGLE_SUB). `--secrets` also (re)sets every secret
# from the key files beside it. Run from anywhere; needs `npm install --no-workspaces` in worker/ once.
set -euo pipefail
cd "$(dirname "$0")"
C=${FLEET_CONFIG_DIR:-$HOME/.config/fleet}
if [ "${1:-}" = --secrets ]; then
  put() { printf %s "$2" | npx wrangler secret put "$1" >/dev/null && echo "secret $1 set"; }
  put GOOGLE_CLIENT_ID "$(sed -n 1p "$C/google-oauth")"
  put GOOGLE_CLIENT_SECRET "$(sed -n 2p "$C/google-oauth")"
  for k in UPLINK WATCHDOG SESSION; do put "${k}_KEY" "$(tr -d '\n' < "$C/$(echo "$k" | tr A-Z a-z).key")"; done
  put VAPID_PRIVATE_KEY "$(cat "$C/vapid.jwk")"
fi
args=()
while IFS='=' read -r k v; do
  [ -n "$k" ] && [ "${k#\#}" = "$k" ] && args+=(--var "$k:$v")
done < "$C/worker-vars"
npx wrangler deploy "${args[@]}"
