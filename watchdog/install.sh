#!/usr/bin/env bash
# Install the fleet watchdog as the owner's user units (STEP-5-PLAN item 7). No sudo: the watchdog's own sudo
# use is limited by /etc/sudoers.d/fleet-watchdog. Re-running updates the script and units and keeps watchdog.env.
#   watchdog/install.sh [rc-dir]    rc-dir: where `claude remote-control` runs (default: this repo)
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
RC_DIR=${1:-$(dirname "$here")}
C=$HOME/.config/fleet
U=$HOME/.config/systemd/user
mkdir -p "$HOME/.local/share/fleet-watchdog" "$U"
install -m 755 "$here/fleet-watchdog.sh" "$HOME/.local/share/fleet-watchdog/fleet-watchdog.sh"
install -m 644 "$here/fleet-watchdog.service" "$here/fleet-watchdog.timer" "$here/fleet-rc.service" "$U/"

[ -r "$C/watchdog.key" ] || { echo "missing $C/watchdog.key (made with the Worker's secrets)" >&2; exit 1; }
if [ ! -e "$C/watchdog.env" ]; then
  # Absolute paths: systemd's EnvironmentFile does not expand variables.
  umask 077
  cat > "$C/watchdog.env" <<EOF
WORKER_URL=https://cc-orchestrator.example.com
WATCHDOG_KEY_FILE=$C/watchdog.key
RC_DIR=$RC_DIR
RC_NAME=fleet
RC_ENABLED=1
EOF
  echo "wrote $C/watchdog.env"
fi

echo "sudo rule check (both lines should be listed):"
sudo -n -l 2>/dev/null | grep -E 'systemctl --user -M fleet@|journalctl _UID' || echo "  NOT FOUND: the watchdog cannot restart fleetd or read its log"

systemctl --user daemon-reload
systemctl --user enable --now fleet-rc.service
systemctl --user enable --now fleet-watchdog.timer
systemctl --user start fleet-watchdog.service
sleep 2
systemctl --user --no-pager status fleet-rc.service | sed -n 1,4p
journalctl --user -u fleet-watchdog.service -n 10 --no-pager -o cat
echo "linger (units run without a login, needed after a reboot): $(loginctl show-user "$USER" -p Linger --value)"
