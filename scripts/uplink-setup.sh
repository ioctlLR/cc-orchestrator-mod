#!/usr/bin/env bash
# Step 5: turn on fleetd's uplink in the `fleet` user's config (run as the owner; asks for sudo).
# Copies the Worker URL and uplink key across the user boundary and adds the owner's Google subject
# to the account. Then deploy a release from this checkout and restart fleetd.
set -euo pipefail
C=/home/fleet/.config/fleet
ACCOUNT=${1:-owner}
SUB=$(sed -n 's/^OWNER_GOOGLE_SUB=//p' ~/.config/fleet/worker-vars)
[ -n "$SUB" ] || { echo "no OWNER_GOOGLE_SUB in ~/.config/fleet/worker-vars" >&2; exit 1; }

sudo -u fleet install -m 600 /dev/stdin "$C/uplink.key" < ~/.config/fleet/uplink.key
printf '{ "url": "https://cc-orchestrator.example.com" }\n' | sudo -u fleet install -m 640 /dev/stdin "$C/worker.json"
sudo -u fleet sh -c "jq --arg s '$SUB' '. + {google_sub: \$s}' '$C/accounts/$ACCOUNT.json' > '$C/accounts/$ACCOUNT.json.new' \
  && chmod 640 '$C/accounts/$ACCOUNT.json.new' && mv '$C/accounts/$ACCOUNT.json.new' '$C/accounts/$ACCOUNT.json'"
echo "uplink config written for account $ACCOUNT"

cd "$(dirname "$0")/.."
PATH=/usr/bin:$PATH fleetd/bin/fleet deploy
sudo systemctl --user -M fleet@ restart fleetd.service
sleep 5
sudo journalctl --user -M fleet@ -u fleetd.service -n 30 --no-pager | grep -iE "uplink|error" || true
