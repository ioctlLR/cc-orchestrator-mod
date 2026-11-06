#!/usr/bin/env bash
# Step 5: turn on fleetd's uplink in the `fleet` user's config (run as the owner; asks for sudo).
# Copies the Worker URL and uplink key across the user boundary and adds the owner's Google subject
# to the account. Then deploy a release from this checkout and restart fleetd.
set -euo pipefail
C=/home/fleet/.config/fleet
ACCOUNT=${1:-owner}
SUB=$(sed -n 's/^OWNER_GOOGLE_SUB=//p' ~/.config/fleet/worker-vars)
[ -n "$SUB" ] || { echo "no OWNER_GOOGLE_SUB in ~/.config/fleet/worker-vars" >&2; exit 1; }

# Through a pipe and `cat`: `install /dev/stdin` reopens the path, which `fleet` cannot do for a file in the owner's home.
cat ~/.config/fleet/uplink.key | sudo -u fleet sh -c "umask 077 && cat > '$C/uplink.key'"
printf '{ "url": "https://cc-orchestrator.example.com" }\n' | sudo -u fleet sh -c "umask 027 && cat > '$C/worker.json'"
sudo -u fleet sh -c "jq --arg s '$SUB' '. + {google_sub: \$s}' '$C/accounts/$ACCOUNT.json' > '$C/accounts/$ACCOUNT.json.new' \
  && chmod 640 '$C/accounts/$ACCOUNT.json.new' && mv '$C/accounts/$ACCOUNT.json.new' '$C/accounts/$ACCOUNT.json'"
echo "uplink config written for account $ACCOUNT"

cd "$(dirname "$0")/.."
PATH=/usr/bin:$PATH fleetd/bin/fleet deploy
sudo systemctl --user -M fleet@ restart fleetd.service
sleep 5
sudo journalctl _UID=$(id -u fleet) _SYSTEMD_USER_UNIT=fleetd.service -n 30 --no-pager | grep -iE "uplink|error" || true
